/**
 * Integration test: the payable aging as of a date (plan step 9 §2.3, PR-9.A2, E2-R18;
 * services/reports/agingAsOf.ts supplierAgingAsOf).
 *
 * Fixture year 2410 (unique to this file), cut-over 1 January, business day "today" pinned to 30 June.
 * Everything runs in a rollback transaction built by paymentFlowFixture, through the real services:
 * - acceptance: a PI of 10 jt paid 8 jt on the 5th, revised down 3 jt on the 12th (a Supplier credit
 *   of 1 jt): 2 jt as of the 6th, 0 as of the 13th with the 1 jt in Uang Muka Pembelian, outside the
 *   aging; the grand total as of the 11th is still 10 jt;
 * - a revision credit made at 05:00 WIB is dated that business day, and one released in part, then in
 *   full, by deposit apply cancels counts until each release (its rows cancelled, its journals dated);
 * - an upward revision, a Supplier deposit application and the due date each count from their day;
 * - a purchase return takes its payable part off from its date (STT, PI, return; seedStock and
 *   assertLedgerInvariant);
 * - the opening payable of a Supplier ages from the cut-over and a Pay without invoices takes it
 *   from its own date; a Both party has its payable opening here and its receivable one on the
 *   Customer side;
 * - an invoice cancelled now never shows, and the GL AP as of any date has no row of it (#4);
 * - a manual journal is the party's adjustment, a cash-book row on AP a difference (#5), a row
 *   without a party lands in the row without a party, and assertReportsAgree rejects a payable
 *   difference on a party it is told is clean.
 * Every test checks that the aging as of today equals the stored outstanding of every fixture
 * purchase invoice, then ends with assertArApClean and assertReportsAgree over the same clean parties
 * (both agings = GL AR / GL AP).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { applyDepositInTx, cancelApplicationInTx } from '../../services/depositSettlement';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import { postJournal } from '../../services/ledger/postJournal';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import { partyBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { roleAccountIds } from '../../services/ledger/partyRules';
import {
  customerAgingAsOf, payableDocumentsAsOf, supplierAgingAsOf, type AgingReport,
} from '../../services/reports/agingAsOf';
import {
  assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, vendorDeposit, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { invoiceReceipt, piServiceLine, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertReportsAgree, partyOpening, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2410;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const TODAY = day('06-30');
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
}, 60_000);

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** Moves the Date clock to `hhmm` WIB (default 10:00) of a fixture day (a price revision is dated the day it is made). */
const clockAt = (at: string, hhmm = '10:00') => vi.setSystemTime(new Date(`${at}T${hhmm}:00+07:00`));

/** As of today the rebuilt outstanding of every fixture purchase invoice equals the stored one (plan §2.3 self-check). */
async function expectStoredIdentity(tx: Tx) {
  const year = { gte: new Date(`${Y}-01-01T00:00:00+07:00`), lt: new Date(`${Y + 1}-01-01T00:00:00+07:00`) };
  const stored = await tx.purchaseInvoice.findMany({
    where: { date: year, status: { notIn: ['Draft', 'Cancelled'] } }, select: { id: true, partyId: true, outstanding: true },
  });
  const partyIds = [...new Set(stored.map((i) => i.partyId))];
  const rebuilt = await payableDocumentsAsOf(tx, TODAY, { partyIds, includeSettled: true });
  const pairs = (rows: Array<[string, string]>) => rows.sort(([a], [b]) => a.localeCompare(b));
  expect(pairs(rebuilt.map((r) => [r.id, r.outstanding.toFixed(2)]))).toEqual(pairs(stored.map((i) => [i.id, i.outstanding.toFixed(2)])));
  for (const r of rebuilt) expect(r.outstanding.toFixed(2), r.number).toBe(r.storedOutstanding.toFixed(2));
}

/** `fn` returns the parties whose subledgers must equal the GL (default Supplier A and B). */
async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<string[] | void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      clockAt(TODAY);
      try {
        await setCutoverDay(tx, day('01-01'));
        const w = await createPaymentFlowWorld(tx, Y);
        const clean = (await fn(tx, w)) ?? [w.supplierA.id, w.supplierB.id];
        clockAt(TODAY);
        await expectStoredIdentity(tx);
        await assertArApClean(tx, clean);
        await assertReportsAgree(tx, { day: TODAY, fyStart: day('01-01'), agingParties: clean });
      } finally {
        vi.useRealTimers();
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const s = (v: Prisma.Decimal) => v.toFixed(2);
const m = (n: number) => n.toFixed(2);

const row = (r: AgingReport, partyId: string | null) => r.parties.find((p) => p.partyId === partyId);

/** One Supplier's row as of `asOf`: documents left, opening, adjustment, difference, GL. */
async function partyAt(tx: Tx, partyId: string, asOf: string) {
  const r = await supplierAgingAsOf(tx, asOf, { partyIds: [partyId] });
  const p = row(r, partyId);
  return p && {
    documents: p.documents.map((doc) => [doc.id, s(doc.outstanding)]),
    opening: s(p.opening), adjustments: s(p.adjustments), difference: s(p.difference), gl: s(p.gl), total: s(p.total),
  };
}

/** Revises the only line of a purchase invoice to `rate` at `hhmm` WIB of business day `at` (the revision is dated then). */
async function reviseOn(tx: Tx, w: PaymentFlowWorld, invoiceId: string, rate: number, at: string, hhmm?: string) {
  const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: invoiceId } });
  clockAt(at, hhmm);
  try {
    return await revisePurchaseInvoiceInTx(tx, { invoiceId, lines: [{ itemId: line.id, newRate: rate }], reason: 'Koreksi harga Supplier IT2410' }, w.userId);
  } finally {
    clockAt(TODAY);
  }
}

/**
 * The payment world as a purchase-flow world (receiveGoods / invoiceReceipt): an item in Kg on its
 * own leaf inventory account, a warehouse, and a leaf PURCHASE_PRICE_VARIANCE account mapped in the tx.
 */
async function goodsWorld(tx: Tx, w: PaymentFlowWorld): Promise<PurchaseFlowWorld> {
  const stamp = tag();
  const leaf = (label: string, type: 'ASSET' | 'EXPENSE') => tx.account.create({
    data: { name: `IT-AP ${label} ${stamp}`, accountNumber: `IT-AP-${label}-${stamp}`, accountType: type, rootType: type },
  });
  const inventory = await leaf('INV', 'ASSET');
  const ppv = await leaf('PPV', 'EXPENSE');
  await tx.systemAccountMapping.deleteMany({ where: { role: 'PURCHASE_PRICE_VARIANCE' } });
  await tx.systemAccountMapping.create({ data: { role: 'PURCHASE_PRICE_VARIANCE', accountId: ppv.id } });
  systemAccounts.invalidateCache();
  const item = await tx.inventoryItem.create({ data: { code: `IT2410-${stamp}`, name: `Gabah ${stamp}`, unit: 'Kg', isActive: true, accountId: inventory.id } });
  const warehouse = await tx.warehouse.create({ data: { code: `IT2410-${stamp}`, name: `Gudang ${stamp}` } });
  return {
    year: w.year, fyId: w.fyId, userId: w.userId, warehouse, supplierA: w.supplierA, supplierB: w.supplierB,
    accounts: { inventory, cogs: w.accounts.cogs, ppv }, item: { id: item.id, name: item.name, unit: item.unit },
  };
}

/** A journal through the real poster on the mapped AP account and a world leaf. */
async function apJournal(
  tx: Tx, w: PaymentFlowWorld,
  input: { md: string; sourceType: 'MANUAL' | 'CASH_BOOK'; amount: number; partyId: string | null; side: 'debit' | 'credit' },
) {
  const ap = await systemAccounts.getAccount('AP');
  const amount = m(input.amount);
  const apLine = { accountId: ap.id, partyId: input.partyId, debit: input.side === 'debit' ? amount : '0.00', credit: input.side === 'credit' ? amount : '0.00' };
  const other = { accountId: w.accounts.rounding.id, partyId: null, debit: apLine.credit, credit: apLine.debit };
  return postJournal(tx, {
    date: new Date(`${day(input.md)}T10:00:00.000+07:00`), narration: 'IT-AP jurnal', lines: [apLine, other],
    sourceType: input.sourceType, createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
  });
}

d('payable aging as of a date (PR-9.A2)', () => {
  it('acceptance: PI 10 jt paid 8 jt on the 5th, revised down 3 jt on the 12th: 2 jt on the 6th, 0 on the 13th', async () => {
    await inRollback(async (tx, w) => {
      const a = w.supplierA.id;
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      await pay(tx, w, { day: day('03-05'), amount: 8 * JT });
      const revised = await reviseOn(tx, w, pi.id, 7 * JT, day('03-12'));
      expect(revised.revision.toCredit).toBe(m(1 * JT));

      const at = (md: string) => partyAt(tx, a, day(md));
      expect(await at('03-04')).toEqual({ documents: [[pi.id, m(10 * JT)]], opening: '0.00', adjustments: '0.00', difference: '0.00', gl: m(10 * JT), total: m(10 * JT) });
      expect(await at('03-06')).toMatchObject({ documents: [[pi.id, m(2 * JT)]], gl: m(2 * JT), difference: '0.00' });
      expect(await at('03-11')).toMatchObject({ documents: [[pi.id, m(2 * JT)]], gl: m(2 * JT), difference: '0.00' });
      // Settled by the revision: no row at all (GL AP 0), the 1 jt credit sits in Uang Muka Pembelian.
      expect(await at('03-13')).toBeUndefined();
      const vendorDepositIds = await roleAccountIds(tx, 'VENDOR_DEPOSIT', { includeFormer: true });
      const deposits = await partyBalancesAsOf(tx, day('03-13'), vendorDepositIds, { partyIds: [a] });
      expect(s(deposits.get(a)!)).toBe(m(1 * JT));

      const docAt = async (md: string) => (await payableDocumentsAsOf(tx, day(md), { partyIds: [a], includeSettled: true }))[0];
      const before = await docAt('03-11');
      expect([s(before.grandTotal), s(before.payments), s(before.outstanding)]).toEqual([m(10 * JT), m(8 * JT), m(2 * JT)]);
      const after = await docAt('03-12');
      expect([s(after.grandTotal), s(after.payments), s(after.outstanding)]).toEqual([m(7 * JT), m(7 * JT), '0.00']);
    });
  });

  it('a revision credit made before 07:00 WIB and released in part, then in full, by deposit apply cancels', async () => {
    await inRollback(async (tx, w) => {
      const a = w.supplierA.id;
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const { payment: deposit } = await vendorDeposit(tx, w, { day: day('03-02'), amount: 8 * JT });
      const apply = (md: string) => applyDepositInTx(tx, { side: 'VENDOR', depositId: deposit.id, invoiceId: pi.id, amount: 4 * JT, date: day(md), userId: w.userId });
      const first = await apply('03-05');
      const second = await apply('03-06');
      // 05:00 WIB on the 12th is still the 11th in UTC: the credit row is dated the business day.
      const revised = await reviseOn(tx, w, pi.id, 3 * JT, day('03-12'), '05:00');
      expect(revised.revision.toCredit).toBe(m(5 * JT));
      const cancelAt = async (applicationId: string, md: string, hhmm: string) => {
        clockAt(day(md), hhmm);
        try {
          await cancelApplicationInTx(tx, { side: 'VENDOR', applicationId, trail: { cancelledById: w.userId, cancelReason: 'IT2410' } });
        } finally {
          clockAt(TODAY);
        }
      };
      // need = 0 + 4 − 3 = 1 of the 5 jt credit: a part released at 06:00 WIB on the 15th.
      await cancelAt(first.id, '03-15', '06:00');
      // need = 3 + 4 − 3 = 4, the rest: the credit's rows are cancelled, its release journal dated the 20th.
      await cancelAt(second.id, '03-20', '10:00');

      const rows = await tx.paymentAllocation.findMany({
        where: { invoiceId: pi.id, isCancelled: true, payment: { paymentNumber: revised.revision.creditPaymentNumber! } },
        select: { allocatedAmount: true, allocationDate: true },
        orderBy: { allocatedAmount: 'asc' },
      });
      expect(rows.map((r) => [r.allocatedAmount.toFixed(2), r.allocationDate.toISOString().slice(0, 10)]))
        .toEqual([[m(-5 * JT), day('03-12')], [m(1 * JT), day('03-15')]]);

      // Both applications are voided from their own dates; the credit holds 5 jt from the 12th,
      // 4 jt from the 15th, nothing from the 20th, as its release journals do in the GL.
      for (const [md, left] of [['03-11', 10], ['03-12', 8], ['03-14', 8], ['03-15', 7], ['03-19', 7], ['03-20', 3]] as const) {
        expect(await partyAt(tx, a, day(md)), md).toMatchObject({ documents: [[pi.id, m(left * JT)]], gl: m(left * JT), difference: '0.00' });
      }
    });
  });

  it('an upward revision, a Supplier deposit application and the due date each count from their day', async () => {
    await inRollback(async (tx, w) => {
      const b = w.supplierB.id;
      const pi = await submitPurchaseInvoiceInTx(tx, {
        date: day('04-01'), dueDate: day('04-30'), partyId: b,
        items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-AP jasa', rate: 5 * JT, timbanganDiterima: 1 })],
      }, w.userId);
      const { payment: deposit } = await vendorDeposit(tx, w, { day: day('04-02'), amount: 2 * JT, partyId: b });
      await applyDepositInTx(tx, { side: 'VENDOR', depositId: deposit.id, invoiceId: pi.id, amount: 2 * JT, date: day('04-05'), userId: w.userId });
      await reviseOn(tx, w, pi.id, 6 * JT, day('04-10'));

      const left = async (md: string) => {
        const p = await partyAt(tx, b, day(md));
        expect(p?.difference, md).toBe('0.00');
        expect(p?.gl, md).toBe(p?.total);
        return p?.documents;
      };
      expect(await left('04-04')).toEqual([[pi.id, m(5 * JT)]]);
      expect(await left('04-05')).toEqual([[pi.id, m(3 * JT)]]);
      expect(await left('04-09')).toEqual([[pi.id, m(3 * JT)]]);
      expect(await left('04-10')).toEqual([[pi.id, m(4 * JT)]]);

      const [doc] = await payableDocumentsAsOf(tx, day('04-30'), { partyIds: [b] });
      expect([s(doc.grandTotal), s(doc.deposits), doc.age]).toEqual([m(6 * JT), m(2 * JT), { from: day('04-30'), days: 0, bucket: 'current' }]);
      const may = await supplierAgingAsOf(tx, day('05-01'), { partyIds: [b] });
      expect(s(may.totals.buckets.d1to30)).toBe(m(4 * JT));
    });
  });

  it('a purchase return takes its payable part off from its date', async () => {
    await inRollback(async (tx, w) => {
      const g = await goodsWorld(tx, w);
      await seedStock(tx, { itemId: g.item.id, warehouseId: g.warehouse.id, qty: 100, avg: 5_000, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
      const stt = await receiveGoods(tx, g, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });
      const pi = await invoiceReceipt(tx, g, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_000 }] });
      const line = pi.items[0];
      const ret = await submitPurchaseReturnInTx(tx, {
        date: day('03-10'), purchaseInvoiceId: pi.id, items: [{ purchaseInvoiceItemId: line.id, quantity: 200 }], reason: 'Barang rusak',
      }, w.userId);
      expect(s(ret.apReducedAmount)).toBe(m(1 * JT));
      await pay(tx, w, { day: day('03-12'), amount: 1 * JT });

      const at = (md: string) => partyAt(tx, w.supplierA.id, day(md));
      expect(await at('03-09')).toMatchObject({ documents: [[pi.id, m(5 * JT)]], gl: m(5 * JT), difference: '0.00' });
      expect(await at('03-10')).toMatchObject({ documents: [[pi.id, m(4 * JT)]], gl: m(4 * JT), difference: '0.00' });
      expect(await at('03-12')).toMatchObject({ documents: [[pi.id, m(3 * JT)]], gl: m(3 * JT), difference: '0.00' });
      const [doc] = await payableDocumentsAsOf(tx, day('03-12'), { partyIds: [w.supplierA.id] });
      expect([s(doc.returns), s(doc.payments)]).toEqual([m(1 * JT), m(1 * JT)]);
      await assertLedgerInvariant(tx, [g.item.id], { warehouses: true });
    });
  });

  it('an opening payable ages from the cut-over and a Pay takes it from its date; a Both party sits on both sides', async () => {
    await inRollback(async (tx, w) => {
      const a = w.supplierA.id;
      await partyOpening(tx, { partyId: a, subledger: 'AP', amount: 30 * JT, userId: w.userId });
      const both = await tx.party.create({ data: { name: `IT-AP Dua sisi ${tag()}`, partyType: 'Both', isActive: true } });
      await partyOpening(tx, { partyId: both.id, subledger: 'AP', amount: 10 * JT, userId: w.userId });
      await partyOpening(tx, { partyId: both.id, subledger: 'AR', amount: 4 * JT, userId: w.userId });

      // 1 January to 31 March is 89 days.
      const march = row(await supplierAgingAsOf(tx, day('03-31'), { partyIds: [a] }), a)!;
      expect([s(march.opening), march.openingDay, s(march.buckets.d61to90), s(march.difference)]).toEqual([m(30 * JT), day('01-01'), m(30 * JT), '0.00']);
      expect((await supplierAgingAsOf(tx, `${Y - 1}-12-31`, { partyIds: [a] })).parties).toEqual([]);

      await pay(tx, w, { day: day('04-15'), amount: 5 * JT });
      expect(await partyAt(tx, a, day('04-14'))).toMatchObject({ opening: m(30 * JT), gl: m(30 * JT), difference: '0.00' });
      expect(await partyAt(tx, a, day('04-15'))).toMatchObject({ opening: m(25 * JT), gl: m(25 * JT), difference: '0.00' });

      expect(await partyAt(tx, both.id, day('04-15'))).toMatchObject({ opening: m(10 * JT), gl: m(10 * JT), difference: '0.00' });
      const receivable = row(await customerAgingAsOf(tx, day('04-15'), { partyIds: [both.id] }), both.id)!;
      expect([s(receivable.opening), s(receivable.gl), s(receivable.difference)]).toEqual([m(4 * JT), m(4 * JT), '0.00']);
      return [a, w.supplierB.id, both.id];
    });
  });

  it('an invoice cancelled now is in no aging and in no GL as of any date (#4)', async () => {
    await inRollback(async (tx, w) => {
      const kept = await purchaseInvoice(tx, w, { day: day('05-01'), amount: 2 * JT });
      const voided = await purchaseInvoice(tx, w, { day: day('05-01'), amount: 3 * JT });
      await cancelPurchaseInvoiceInTx(tx, voided.id, { cancelledById: w.userId, cancelReason: null });
      for (const asOf of [day('05-01'), day('05-15'), TODAY]) {
        const docs = await payableDocumentsAsOf(tx, asOf, { partyIds: [w.supplierA.id], includeSettled: true });
        expect(docs.map((x) => x.id), asOf).toEqual([kept.id]);
        expect(await partyAt(tx, w.supplierA.id, asOf), asOf).toMatchObject({ gl: m(2 * JT), difference: '0.00' });
      }
    });
  });

  it('a manual journal is an adjustment, a cash-book row on AP a difference (#5), a row without a party its own row', async () => {
    await inRollback(async (tx, w) => {
      const a = w.supplierA.id;
      const b = w.supplierB.id;
      await apJournal(tx, w, { md: '03-05', sourceType: 'MANUAL', amount: 2 * JT, partyId: a, side: 'credit' });
      await apJournal(tx, w, { md: '03-06', sourceType: 'CASH_BOOK', amount: 1_500_000, partyId: b, side: 'debit' });
      await apJournal(tx, w, { md: '03-07', sourceType: 'MANUAL', amount: 700_000, partyId: null, side: 'credit' });

      expect(await partyAt(tx, a, day('03-04'))).toBeUndefined();
      expect(await partyAt(tx, a, day('03-05'))).toEqual({ documents: [], opening: '0.00', adjustments: m(2 * JT), difference: '0.00', gl: m(2 * JT), total: m(2 * JT) });
      expect(await partyAt(tx, b, day('03-06'))).toMatchObject({ adjustments: '0.00', difference: m(-1_500_000), gl: m(-1_500_000), total: m(-1_500_000) });

      // The row without a party: compared before and after, other years may hold such rows.
      const noParty = async (md: string) => (row(await supplierAgingAsOf(tx, day(md)), null)?.gl ?? new Prisma.Decimal(0));
      expect(s((await noParty('03-07')).sub(await noParty('03-06')))).toBe(m(700_000));
      const all = await supplierAgingAsOf(tx, day('03-07'));
      expect(all.parties[all.parties.length - 1].partyId).toBeNull();
      // Supplier B's subledger differs from the GL on purpose (the cash-book row): told it is clean,
      // the helper fails on its payable difference.
      await expect(assertReportsAgree(tx, { day: TODAY, fyStart: day('01-01'), agingParties: [b] }))
        .rejects.toThrow(`payable aging ${TODAY} party ${b}: documents 0.00 + opening 0.00 + adjustment 0.00 differ from the GL -1500000.00 by -1500000.00`);
      return [a];
    });
  });
});
