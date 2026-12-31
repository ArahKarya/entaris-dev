/**
 * Integration test: the read-only reports audit (scripts/repair/e9-reports-audit.ts, core in
 * services/audit/reportsAudit.ts; plan step 9, PR-9.0).
 *
 * Fixture year 2401, created inside one rollback transaction. The delivery and invoice flows run
 * through the real services (stock in through seedStock, the ledger invariant is asserted); the
 * states older code or data left behind (accounts cash by prefix only, ledger rows on a group
 * account, opening journals and payments, an invoice without its ledger rows, a Supplier balance
 * without invoices, a Receive a legacy refund reduced in place, duplicate reconciliation matches,
 * invoice lines off their loaded cost) are written as rows directly, ledger rows only in balanced
 * journals (the payments carry none). The audit then runs after SET TRANSACTION READ ONLY, so any
 * write by a section would fail the test. Assertions are limited to
 * the fixture rows (keys): each section reports its fixture row(s) with the expected cause.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createSalesFlowWorld, deliver, invoiceDelivery } from '../helpers/salesFlowFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { runReportsAudit, type ReportsAuditRow, type ReportsAuditSectionResult } from '../../services/audit/reportsAudit';

const Y = 2401;
const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      try {
        await fn(tx);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const at = (day: string) => new Date(`${Y}-${day}T00:00:00.000Z`);

async function mappedAccount(tx: Tx, role: string) {
  const m = await tx.systemAccountMapping.findFirst({ where: { role }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], include: { account: true } });
  if (!m) throw new Error(`No ${role} mapping (run the seed).`);
  return m.account;
}

const byNumber = (tx: Tx, accountNumber: string) => tx.account.findUniqueOrThrow({ where: { accountNumber } });

type Line = { accountId: string; debit?: number; credit?: number; partyId?: string };

/** Every state the audit looks for, one per cause, all under the fixture tag. */
async function buildWorld(tx: Tx) {
  const w = await createSalesFlowWorld(tx, Y);
  const base = { fiscalYearId: w.fyId, createdBy: w.userId };
  const [cash, equity, ap] = [await mappedAccount(tx, 'CASH'), await mappedAccount(tx, 'OPENING_EQUITY'), await mappedAccount(tx, 'AP')];
  const account = (number: string, rootType: 'ASSET' | 'LIABILITY' | 'REVENUE' | 'EXPENSE', extra: { parentId?: string; isGroup?: boolean } = {}) =>
    tx.account.create({ data: { name: `IT-RA ${number}`, accountNumber: number, accountType: rootType, rootType, ...extra } });
  const expense = await account(`IT-RA-X-${tag}`, 'EXPENSE');
  const journal = async (n: string, day: string, lines: Line[], opts: { ledger?: boolean; sourceType?: 'OPENING' | 'MANUAL'; narration?: string } = {}) => {
    const je = await tx.journalEntry.create({ data: {
      ...base, entryNumber: `JV-RA-${tag}-${n}`, date: at(day), status: 'Submitted', sourceType: opts.sourceType, narration: opts.narration,
      items: { create: lines.map((l) => ({ accountId: l.accountId, partyId: l.partyId ?? null, debit: l.debit ?? 0, credit: l.credit ?? 0 })) },
    }, include: { items: true } });
    if (opts.ledger !== false) {
      await tx.accountingLedgerEntry.createMany({ data: je.items.map((i) => ({
        date: je.date, accountId: i.accountId, partyId: i.partyId, debit: i.debit, credit: i.credit,
        referenceType: 'JournalEntry', referenceId: je.id, fiscalYearId: w.fyId,
      })) });
    }
    return je;
  };

  // cash-prefix: one account under 1.1, one under a CASH account's own number; neither mapped.
  const under11 = await account(`1.1.IT${tag}`, 'ASSET');
  const underCash = await account(`${cash.accountNumber}IT${tag}`, 'ASSET');
  const cashUse = await journal('CP', '03-01', [{ accountId: under11.id, debit: 1000 }, { accountId: underCash.id, debit: 500 }, { accountId: expense.id, credit: 1500 }]);
  const under11Row = cashUse.items.find((i) => i.accountId === under11.id)!;

  // report-groups: inherited from 1.6 and 7, a root type 1.6 does not allow, no pattern at all.
  const [fixedAssets, otherIncome] = [await byNumber(tx, '1.6'), await byNumber(tx, '7')];
  const truck = await account(`1.6.IT${tag}`, 'ASSET', { parentId: fixedAssets.id });
  const wrongRoot = await account(`1.6.IL${tag}`, 'LIABILITY', { parentId: fixedAssets.id });
  const interest = await account(`7.IT${tag}`, 'REVENUE', { parentId: otherIncome.id });

  // group-postings: a group account carrying ledger rows.
  const group = await account(`IT-RA-G-${tag}`, 'EXPENSE', { isGroup: true });
  await journal('GP', '03-02', [{ accountId: group.id, debit: 200 }, { accountId: expense.id, credit: 200 }]);

  // opening-source: a tagged opening journal on cash, an untagged "Saldo awal" journal, an opening deposit payment.
  const opening = await journal('OB', '01-01', [{ accountId: cash.id, debit: 300 }, { accountId: equity.id, credit: 300 }], { sourceType: 'OPENING', ledger: false });
  const untagged = await journal('SA', '01-01', [{ accountId: expense.id, debit: 50 }, { accountId: under11.id, credit: 50 }],
    { sourceType: 'MANUAL', narration: `Saldo awal akun: uji ${tag}`, ledger: false });
  const customer = await tx.party.create({ data: { name: `IT-RA Customer ${tag}`, partyType: 'Customer' } });
  const supplier = await tx.party.create({ data: { name: `IT-RA Supplier ${tag}`, partyType: 'Supplier' } });
  const payment = (n: string, data: { paymentType: 'Receive' | 'CustomerDeposit'; accountId: string; status: 'Submitted' | 'Cancelled'; journalEntryId?: string }) =>
    tx.payment.create({ data: { ...base, paymentNumber: `PAY-RA-${tag}-${n}`, date: at('01-01'), partyId: customer.id, amount: 300, ...data } });
  const openingDeposit = await payment('OD', { paymentType: 'CustomerDeposit', accountId: equity.id, status: 'Submitted', journalEntryId: opening.id });

  // aging-vs-gl: an invoice without ledger rows, a Supplier balance without invoices, a cancelled Receive without allocation rows.
  const orphanInvoice = await tx.salesInvoice.create({ data: {
    ...base, invoiceNumber: `SI-RA-${tag}`, date: at('04-01'), partyId: customer.id, status: 'Submitted', grandTotal: 1000, outstanding: 1000,
    items: { create: [{ itemName: w.item.name, inventoryItemId: w.item.id, quantity: 2, unit: 'kg', rate: 500, amount: 1000, accountId: expense.id }] },
  } });
  await journal('AP', '04-02', [{ accountId: expense.id, debit: 400 }, { accountId: ap.id, credit: 400, partyId: supplier.id }]);
  const cancelledReceive = await payment('CR', { paymentType: 'Receive', accountId: cash.id, status: 'Cancelled' });
  // ... and a live Receive left unallocated with a later refund without a source (a legacy refund reduced it in place).
  const refundParty = await tx.party.create({ data: { name: `IT-RA Refund Customer ${tag}`, partyType: 'Customer' } });
  const refundPayment = (n: string, paymentType: 'Receive' | 'CustomerRefund', day: string, amount: number) => tx.payment.create({ data: {
    ...base, paymentNumber: `PAY-RA-${tag}-${n}`, date: at(day), partyId: refundParty.id, amount, paymentType, accountId: cash.id, status: 'Submitted',
  } });
  const reducedReceive = await refundPayment('RR', 'Receive', '05-01', 700);
  await refundPayment('RF', 'CustomerRefund', '05-02', 700);

  // recon-duplicates: the 1.1 account's row matched in two reconciliations; Completed ones off the statement.
  const recon = (day: string, statementBalance: number, bookBalance: number, status: 'Draft' | 'Completed') =>
    tx.bankReconciliation.create({ data: { accountId: under11.id, statementDate: at(day), statementBalance, bookBalance, status, createdBy: w.userId } });
  const recA = await recon('03-31', 1000, 1000, 'Draft');
  const recB = await recon('03-31', 1000, 900, 'Completed');
  const recEarly = await recon('02-28', 1000, 1000, 'Completed');
  // The state the audit looks for predates the 9.B1 unique index; dropped inside the rolled-back transaction only.
  await tx.$executeRawUnsafe('DROP INDEX IF EXISTS "bank_reconciliation_items_matched_entry_key"');
  for (const r of [recA, recB]) await tx.bankReconciliationItem.create({ data: { reconciliationId: r.id, ledgerEntryId: await aleOf(tx, under11Row.id, cashUse.id), isMatched: true } });

  // sales-cost: three notes billed through the services at 5.000/kg; one loaded cost raised, one cleared, one left.
  await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 100, avg: 5000, date: `${Y}-01-10`, fiscalYearId: w.fyId, userId: w.userId });
  const billed = [];
  for (const [i, qty] of [10, 5, 4].entries()) {
    const note = await deliver(tx, w, `${Y}-02-0${i + 1}`, [{ qty }]);
    const items = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: note.id } });
    billed.push(await invoiceDelivery(tx, w, `${Y}-02-1${i + 1}`, { items }, { rate: 9000 }));
  }
  const [raised, cleared, kept] = billed;
  // One note billed by two Invoices, 6 and 4 of its 10 kg: each carries its part of the note's cost.
  const split = await deliver(tx, w, `${Y}-02-05`, [{ qty: 10 }]);
  const splitItems = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: split.id } });
  const parts = [];
  for (const [i, qty] of [6, 4].entries()) parts.push(await invoiceDelivery(tx, w, `${Y}-02-1${i + 5}`, { items: splitItems }, { rate: 9000, qty }));
  // An old note billed whole by an Invoice of 10,5 kg for its 10 kg (-CORR-QTY): the 0,5 kg of loaded cost left no stock.
  const whole = await deliver(tx, w, `${Y}-02-08`, [{ qty: 10 }]);
  const overBilled = await invoiceDelivery(tx, w, `${Y}-02-18`, { items: await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: whole.id } }) }, { rate: 9000 });
  await tx.deliveryOrder.update({ where: { id: whole.id }, data: { costPostedBy: 'INVOICE' } });
  const [overLine] = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: overBilled.id } });
  await tx.salesInvoiceItem.update({ where: { id: overLine!.id }, data: { quantity: 10.5, unitCostLoaded: Number(overLine!.unitCostLoaded) } });
  await tx.salesInvoiceItem.updateMany({ where: { salesInvoiceId: raised!.id }, data: { unitCostLoaded: 6000 } });
  await tx.salesInvoiceItem.updateMany({ where: { salesInvoiceId: cleared!.id }, data: { unitCostLoaded: null } });

  return {
    w, cash, under11, underCash, truck, wrongRoot, interest, group, opening, untagged, openingDeposit, customer, supplier, orphanInvoice,
    cancelledReceive, reducedReceive, under11Row, cashUse, recB, recEarly, raised: raised!, cleared: cleared!, kept: kept!, parts, overBilled,
  };
}

/** Id of the ledger row written for a journal line (same account and reference). */
async function aleOf(tx: Tx, journalItemId: string, journalId: string): Promise<string> {
  const item = await tx.journalItem.findUniqueOrThrow({ where: { id: journalItemId } });
  const e = await tx.accountingLedgerEntry.findFirstOrThrow({ where: { referenceId: journalId, accountId: item.accountId } });
  return e.id;
}

const sectionOf = (results: readonly ReportsAuditSectionResult[], section: string) => results.find((s) => s.id === section)!;
const causesOf = (results: readonly ReportsAuditSectionResult[], section: string, key: string): string[] =>
  sectionOf(results, section).rows.filter((r) => r.key === key).map((r) => r.cause).sort();
const rowOf = (results: readonly ReportsAuditSectionResult[], section: string, key: string, cause: string): ReportsAuditRow | undefined =>
  sectionOf(results, section).rows.find((r) => r.key === key && r.cause === cause);

d('reports audit (read-only)', () => {
  it('reports every fixture state in its section and writes nothing', async () => {
    await inRollback(async (tx) => {
      const f = await buildWorld(tx);

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runReportsAudit(tx);
      expect(results.map((s) => [s.id, s.unavailable, s.failed])).toEqual(results.map((s) => [s.id, null, null]));

      // cash-prefix: both unmapped accounts with their uses; a mapped CASH account never.
      const under11 = rowOf(results, 'cash-prefix', f.under11.id, 'under-1.1');
      expect(under11?.amount).toBe('1000.00');
      expect(under11?.detail).toContain('1 ledger rows');
      expect(under11?.detail).toContain('3 bank_reconciliations.account_id');
      expect(causesOf(results, 'cash-prefix', f.underCash.id)).toEqual(['under-cash-account-number']);
      expect(causesOf(results, 'cash-prefix', f.cash.id)).toEqual([]);

      // report-groups (open question #1 defaults).
      const groupOf = async (number: string) => rowOf(results, 'report-groups', (await byNumber(tx, number)).id, 'pattern')?.who;
      expect(await groupOf('6.17')).toBe('INCOME_TAX / OPERATING');
      expect(await groupOf('1.2.3')).toBe('NON_CURRENT_ASSET / INVESTING');
      expect(await groupOf('1.8')).toBe('CURRENT_ASSET / OPERATING');
      expect(rowOf(results, 'report-groups', f.truck.id, 'inherited')?.detail).toContain('inherited from 1.6');
      expect(rowOf(results, 'report-groups', f.truck.id, 'inherited')?.who).toBe('NON_CURRENT_ASSET / INVESTING');
      expect(rowOf(results, 'report-groups', f.interest.id, 'inherited')?.who).toBe('OTHER_INCOME / OPERATING');
      expect(causesOf(results, 'report-groups', f.wrongRoot.id)).toEqual(['root-type-mismatch']);
      expect(rowOf(results, 'report-groups', f.under11.id, 'unclassified')?.detail).toContain('1 active ledger row(s)');

      // group-postings: the step-4 section's row for the group account.
      expect(rowOf(results, 'group-postings', f.group.id, 'group')?.amount).toBe('200.00');

      // opening-source.
      expect(rowOf(results, 'opening-source', f.opening.id, 'opening-journal')?.detail).toContain('touches cash: yes');
      expect(rowOf(results, 'opening-source', f.untagged.id, 'opening-untagged')?.detail)
        .toMatch(/^source MANUAL; touches cash: no; matched by: saldo awal narration; narration: Saldo awal akun/);
      expect(rowOf(results, 'opening-source', f.opening.id, 'opening-journal')?.detail).toContain('matched by: OPENING tag, opening equity line;');
      expect(rowOf(results, 'opening-source', f.openingDeposit.id, 'opening-payment')?.who).toBe(f.customer.name);

      // aging-vs-gl: ledger - documents per party; the invoices billed through the services agree.
      expect(rowOf(results, 'aging-vs-gl', f.customer.id, 'ar-differs-from-gl')?.amount).toBe('-1000.00');
      expect(rowOf(results, 'aging-vs-gl', f.supplier.id, 'ap-differs-from-gl')?.amount).toBe('400.00');
      expect(causesOf(results, 'aging-vs-gl', f.w.customer.id)).toEqual([]);
      expect(causesOf(results, 'aging-vs-gl', f.cancelledReceive.id)).toEqual(['cancelled-without-allocation-rows']);
      const reduced = rowOf(results, 'aging-vs-gl', f.reducedReceive.id, 'refund-in-place-candidate');
      expect(reduced?.amount).toBe('700.00');
      expect(reduced?.date).toBe(`${Y}-05-01`);
      expect(reduced?.detail).toContain(`PAY-RA-${tag}-RF 700`);
      expect(sectionOf(results, 'aging-vs-gl').rows.filter((r) => r.cause === 'refund-without-source')).toEqual([]);

      // recon-duplicates.
      const aleId = await aleOf(tx, f.under11Row.id, f.cashUse.id);
      expect(rowOf(results, 'recon-duplicates', aleId, 'matched-in-several')?.detail).toContain('matched in 2 reconciliations');
      expect(rowOf(results, 'recon-duplicates', f.recB.id, 'completed-with-difference')?.amount).toBe('100.00');
      const early = rowOf(results, 'recon-duplicates', f.recEarly.id, 'completed-book-not-as-of');
      expect(early?.detail).toContain('ledger balance at the statement day 0');
      expect(early?.amount).toBe('1000.00');

      // sales-cost: per invoice and item.
      const key = (invoiceId: string) => `${invoiceId}:${f.w.item.id}`;
      expect(causesOf(results, 'sales-cost', key(f.orphanInvoice.id))).toEqual(['line-without-movement']);
      expect(rowOf(results, 'sales-cost', key(f.raised.id), 'unit-cost-differs')?.amount).toBe('10000.00');
      expect(rowOf(results, 'sales-cost', key(f.cleared.id), 'unit-cost-missing')?.amount).toBe('25000.00');
      expect(causesOf(results, 'sales-cost', key(f.kept.id))).toEqual([]);
      expect(f.parts.map((part) => causesOf(results, 'sales-cost', key(part.id)))).toEqual([[], []]);
      const over = rowOf(results, 'sales-cost', key(f.overBilled.id), 'unit-cost-differs');
      expect(over).toBeDefined();
      expect(Number(over?.amount)).toBeCloseTo(Number(over?.detail.match(/loaded cost ([\d.]+)/)![1]) / 21, 2);

      // perf: one plan per ledger query shape.
      const perf = sectionOf(results, 'perf').rows;
      expect(perf.map((r) => r.key)).toEqual(['accountBalancesAsOf', 'accountTrial', 'accountMovements-excluding-OPENING', 'partyBalancesAsOf', 'ledgerLines']);
      for (const r of perf) expect(r.detail).toMatch(/^execution [\d.]+ ms, planning [\d.]+ ms, \d+ row\(s\); buffers hit \d+ read \d+; ledger read by (?!nothing)/);

      // The stock flows of the fixture keep the item ledger invariant (a read, so it runs under READ ONLY).
      await assertLedgerInvariant(tx, [f.w.item.id]);

      // The audit really ran read-only: the same transaction refuses a write (it aborts, then is rolled back).
      await expect(tx.$executeRaw`UPDATE accounts SET name = name WHERE id = ${f.group.id}`).rejects.toThrow(/read-only/);
    });
  }, 120_000); // three deliveries and invoices through the services, then every section over the whole database

  it('runs one chosen section only, still read-only', async () => {
    await inRollback(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runReportsAudit(tx, { only: ['report-groups'] });
      expect(results.map((s) => [s.id, s.unavailable, s.failed])).toEqual([['report-groups', null, null]]);
      const seed = rowOf(results, 'report-groups', (await byNumber(tx, '6.17')).id, 'pattern');
      expect(seed?.who).toBe('INCOME_TAX / OPERATING');
    });
  });
});
