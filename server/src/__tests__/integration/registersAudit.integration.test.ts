/**
 * Integration test: the read-only registers audit (scripts/repair/e10-registers-audit.ts, core in
 * services/audit/registersAudit.ts; plan step 10, PR-10.0).
 *
 * Fixture year 2431, created inside one rollback transaction; the audit runs as of 20 December of
 * that year. The states the audit looks for (schedules of the old month rule, assets disposed
 * without a journal, skipped recurring months, settlements before their deposit, balances moved by
 * a role change) come from older code, so the documents are written as rows directly, their ledger
 * rows only in balanced journals. PROJECT_GUARANTEE and EMPLOYEE_ADVANCE are mapped to fixture
 * accounts inside the transaction. The audit runs after SET TRANSACTION READ ONLY, so any write by a
 * section would fail the test. Assertions are limited to the fixture rows (keys).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type JournalSourceType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { assertReportsAgree, createReportWorld, leaf, mapWorldCash } from '../helpers/reportFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { sourceKeys } from '../../services/ledger/journalSource';
import { runRegistersAudit, type RegistersAuditRow, type RegistersAuditSectionResult } from '../../services/audit/registersAudit';

const Y = 2431;
const NOW = new Date(`${Y}-12-20T03:00:00.000Z`);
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
const at = (day: string) => new Date(`${day.length === 5 ? `${Y}-${day}` : day}T00:00:00.000Z`);

type Line = [accountId: string, debit: number, credit: number];

async function buildWorld(tx: Tx) {
  // The audit runs before the step 10 migrations, whose constraints refuse these states; dropped until the rollback.
  await tx.$executeRaw`ALTER TABLE fixed_assets DROP CONSTRAINT IF EXISTS fixed_assets_salvage_within_cost_check`;
  await tx.$executeRaw`DROP INDEX IF EXISTS journal_entries_recurring_source_key_key`;
  const w = await createReportWorld(tx, Y);
  await mapWorldCash(tx, w);
  const { cash, capital, expense } = w.accounts;
  const asset = async (label: string) => (await leaf(tx, label, 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING')).id;
  const map = (role: string, accountId: string) => tx.systemAccountMapping.create({ data: { role, accountId, sortOrder: 900 } });
  const base = { fiscalYearId: w.fy.id, createdBy: w.userId };
  let created = 0;
  const journal = async (n: string, day: string, lines: Line[], opts: { sourceType?: JournalSourceType; sourceKey?: string; narration?: string; number?: string } = {}) => {
    const { number, ...rest } = opts;
    // created_at in call order: now() is one instant for the whole transaction.
    const je = await tx.journalEntry.create({ data: {
      ...base, entryNumber: number ?? `JV-RG-${tag}-${n}`, date: at(day), status: 'Submitted', createdAt: new Date(at('01-01').getTime() + ++created * 60_000), ...rest,
      items: { create: lines.map(([accountId, debit, credit]) => ({ accountId, debit, credit })) },
    } });
    await tx.accountingLedgerEntry.createMany({ data: lines.map(([accountId, debit, credit]) => ({
      date: je.date, accountId, debit, credit, referenceType: 'JournalEntry', referenceId: je.id, fiscalYearId: w.fy.id,
    })) });
    return je;
  };

  // Fixed assets. The ledger holds the first one's cost and its March depreciation, posted twice.
  await tx.periodLock.upsert({ where: { id: 1 }, update: { lockDate: at('03-31') }, create: { id: 1, lockDate: at('03-31') } });
  const [cost, accum, other] = [await asset('ASET'), await asset('AKM'), await asset('LAIN')];
  await map('FIXED_ASSET', cost);
  await map('ACCUM_DEPRECIATION', accum);
  await map('DEPRECIATION_EXPENSE', expense.id);
  const fixedAsset = (n: string, data: { acquired: string; cost: number; life: number; salvage?: number; accumulated?: number; accountId?: string; disposed?: string },
    entries: { month: string; amount: number; journalEntryId?: string; posted?: boolean }[]) => tx.fixedAsset.create({ data: {
    ...base, assetNumber: `FA-RG-${tag}-${n}`, name: `IT-RG aset ${n}`, category: 'IT', acquisitionDate: at(data.acquired), acquisitionCost: data.cost,
    usefulLifeMonths: data.life, salvageValue: data.salvage ?? 0, accumulatedDepreciation: data.accumulated ?? 0, bookValue: data.cost - (data.accumulated ?? 0),
    status: data.disposed ? 'Disposed' : 'Active', disposalDate: data.disposed ? at(data.disposed) : null, disposalAmount: data.disposed ? 0 : null,
    assetAccountId: data.accountId ?? cost, depreciationAccountId: expense.id, accumulatedDepAccountId: accum,
    depreciationEntries: { create: entries.map((e, i) => ({
      seq: i + 1, periodDate: at(`${e.month}-01`), amount: e.amount, journalEntryId: e.journalEntryId, isPosted: e.posted ?? e.journalEntryId !== undefined,
    })) },
  }, include: { depreciationEntries: true } });
  await journal('FA', '01-31', [[cost, 6_000_000, 0], [cash.id, 0, 6_000_000]]);
  const dep = (n: string) => journal('', '03-01', [[expense.id, 1_000_000, 0], [accum, 0, 1_000_000]],
    { sourceType: 'DEPRECIATION', number: `DEP-RG-${tag}-${n}`, narration: `Depresiasi ${tag} - ${Y}-03` });
  const [depLinked, depOrphan] = [await dep('1'), await dep('2')];
  // 31 January under the old month rule: March, March, May, May, July, July.
  const jumped = await fixedAsset('JUMP', { acquired: '01-31', cost: 6_000_000, life: 6, accumulated: 1_000_000 }, [
    { month: `${Y}-03`, amount: 1_000_000, journalEntryId: depLinked.id }, ...['03', '05', '05', '07'].map((m) => ({ month: `${Y}-${m}`, amount: 1_000_000 })),
    { month: `${Y}-07`, amount: 999_999.99 },
  ]);
  const old = await fixedAsset('OLD', { acquired: '1990-06-15', cost: 1_200_000, life: 3 }, ['07', '08', '09'].map((m) => ({ month: `1990-${m}`, amount: 400_000 })));
  const disposed = await fixedAsset('SOLD', { acquired: '01-10', cost: 900, salvage: 900, life: 1, disposed: '06-30' },
    [{ month: `${Y}-02`, amount: 0 }, { month: `${Y}-04`, amount: 0 }, { month: `${Y}-08`, amount: 0 }]);
  const negative = await fixedAsset('NEG', { acquired: '10-05', cost: 100, salvage: 150, life: 1, accountId: other }, [{ month: `${Y}-11`, amount: -50, posted: true }]);

  // Recurring: day 31 posted for January, March and May (May twice); due since July; a line on the accumulated account.
  const template = await tx.recurringTemplate.create({ data: {
    name: `IT-RG berulang ${tag}`, templateType: 'journal', frequency: 'monthly', dayOfMonth: 31, nextRunDate: at('07-31'), createdBy: w.userId,
    templateData: { narration: `Berulang ${tag}`, items: [{ accountId: expense.id, debit: '100.00', credit: '0' }, { accountId: accum, debit: '0', credit: '100.00' }] },
  } });
  const run = (n: string, day: string, sourceKey?: string) =>
    journal(n, day, [[expense.id, 100, 0], [cash.id, 0, 100]], { sourceType: 'RECURRING', sourceKey, narration: `Berulang ${tag}` });
  const key = (day: string) => sourceKeys.recurring(template.id, `${Y}-${day}`);
  for (const [n, day] of [['R1', '01-31'], ['R3', '03-31'], ['R5', '05-31'], ['R5B', '05-31']] as const) await run(n, day, key(day));
  const keyless = await run('RN', '05-31');

  // Guarantees: one deposited before the role moved with its balance, one after.
  const [gOld, gNew] = [await asset('JAMINAN-LAMA'), await asset('JAMINAN-BARU')];
  await tx.systemAccountMapping.deleteMany({ where: { role: { in: ['PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE'] } } });
  await map('PROJECT_GUARANTEE', gNew);
  const moveRole = async (role: string, from: string, to: string, day: string, amount: number) => {
    await tx.systemAccountRoleMove.create({ data: { role, fromAccountId: from, toAccountId: to, movedBy: w.userId } });
    return journal(`RM-${role}`, day, [[to, amount, 0], [from, 0, amount]], { sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.remap(role, from, to, `${Y}-${day}`) });
  };
  const guarantee = async (n: string, day: string, accountId: string, amount: number, status: string) => {
    const je = await journal(`G${n}`, day, [[accountId, amount, 0], [cash.id, 0, amount]]);
    return tx.projectGuarantee.create({ data: { ...base, guaranteeNumber: `UJ-RG-${tag}-${n}`, date: at(day), partyId: w.customer.id, guaranteeType: 'Pelaksanaan',
      projectName: 'IT-RG', amount, accountId: cash.id, status, journalEntryId: je.id } });
  };
  const settle = async (n: string, guaranteeId: string, day: string, accountId: string, amount: number) => {
    const je = await journal(`S${n}`, day, [[cash.id, amount, 0], [accountId, 0, amount]]);
    return tx.projectGuaranteeSettlement.create({ data: { guaranteeId, date: at(day), returnAmount: amount, returnAccountId: cash.id, journalEntryId: je.id, createdBy: w.userId } });
  };
  const gFirst = await guarantee('1', '02-10', gOld, 1000, 'Selesai');
  const early = await settle('1', gFirst.id, '02-01', gOld, 300);
  const gReclass = await moveRole('PROJECT_GUARANTEE', gOld, gNew, '06-01', 700);
  const gSecond = await guarantee('2', '07-01', gNew, 500, 'Selesai');
  await settle('2', gSecond.id, '08-01', gNew, 600);

  // Advances: two paid before the role moved, one of them settled on the old account afterwards; three cash book rows.
  const [aOld, aNew] = [await asset('KASBON-LAMA'), await asset('KASBON-BARU')];
  await map('EMPLOYEE_ADVANCE', aNew);
  const requestType = (kind: string) => tx.paymentRequestType.create({ data: { code: `RG-${kind}-${tag}`, name: `IT-RG ${kind}`, kind } });
  const [advanceType, vendorType] = [await requestType('CASH_ADVANCE'), await requestType('VENDOR_PAYMENT')];
  const request = (n: string, typeId: string, amount: number, data: Record<string, unknown>) => tx.paymentRequest.create({ data: {
    number: `PR-RG-${tag}-${n}`, requesterId: w.userId, typeId, payeeName: `IT-RG ${tag}`, purpose: 'uji', totalAmount: amount, status: 'PAID', ...data,
  } });
  const paid = async (n: string, amount: number) => ({ paymentDate: at('02-15'), journalEntryId: (await journal(`P${n}`, '02-15', [[aOld, amount, 0], [cash.id, 0, amount]])).id });
  const noStatus = await request('A1', advanceType.id, 500, await paid('A1', 500));
  const paidFirst = await paid('A2', 400);
  const aReclass = await moveRole('EMPLOYEE_ADVANCE', aOld, aNew, '03-01', 900);
  const settlementJournal = await journal('SA2', '04-10', [[expense.id, 400, 0], [aOld, 0, 400]]);
  const settledOld = await request('A2', advanceType.id, 400, {
    ...paidFirst, settlementStatus: 'SETTLED', settlementDate: at('04-10'), settlementJournalId: settlementJournal.id,
    settlementLines: { create: [{ description: 'taksi', amount: 400, expenseDate: at(`${Y - 1}-12-28`) }] },
  });
  await request('A3', advanceType.id, 0, { settlementStatus: 'OPEN', paymentDate: at('02-15') });
  const draft = await tx.cashBookDraft.create({ data: {
    draftNumber: `DKB-RG-${tag}`, title: 'IT-RG', entryDate: at('09-01'), cashAccountId: cash.id, createdById: w.userId, status: 'Posted',
  } });
  for (const [idx, [description, txnType, amount]] of ([[`Kasbon Budi ${tag}`, 'uang_muka', 300], [` kasbon budi ${tag}`, 'uang_muka', 300], [`Kasbon Budi ${tag}`, 'terima_kasbon', 100]] as const).entries()) {
    const out = txnType === 'uang_muka';
    const je = await journal(`CB${idx}`, '09-01', out ? [[aNew, amount, 0], [cash.id, 0, amount]] : [[cash.id, amount, 0], [aNew, 0, amount]], { sourceType: 'CASH_BOOK' });
    await tx.cashBookDraftRow.create({ data: { draftId: draft.id, idx, rowDate: at('09-01'), description, amount, direction: out ? 'keluar' : 'masuk', txnType, journalEntryId: je.id } });
  }

  // Vendor bills: 5.000.000 and 5.040.000 ten days apart, an invoice of 5.000.000, and one 1,1% away.
  const bill = (n: string, amount: number, status: string, spent: string, data: Record<string, unknown> = {}) => request(n, vendorType.id, amount, {
    status, payeeKind: 'VENDOR', partyId: w.supplier.id, createdAt: at(spent), lines: { create: [{ description: 'jasa', amount, expenseDate: at(spent) }] }, ...data,
  });
  const billA = await bill('V1', 5_000_000, 'PENDING_FINANCE', '09-15');
  const billB = await bill('V2', 5_040_000, 'PAID', '09-25', { paymentDate: at('10-05') });
  const billFar = await bill('V3', 5_100_000, 'APPROVED', '09-26');
  const invoice = await tx.purchaseInvoice.create({ data: {
    ...base, invoiceNumber: `PI-RG-${tag}`, date: at('09-14'), partyId: w.supplier.id, status: 'Submitted', grandTotal: 5_000_000, outstanding: 5_000_000,
  } });

  // The app creates the roles when it starts, so a database that is only migrated and seeded has none.
  await tx.role.upsert({ where: { key: 'Admin' }, update: { isSuperAdmin: true }, create: { key: 'Admin', name: 'Admin', isSuperAdmin: true } });
  // Free postings: a manual journal and a stock movement on register accounts, and a manual journal older than 12 months.
  await journal('M', '11-11', [[aNew, 50, 0], [capital.id, 0, 50]], { sourceType: 'MANUAL' });
  await journal('MO', `${Y - 1}-12-20`, [[aNew, 7, 0], [aNew, 0, 7]], { sourceType: 'MANUAL' });
  const item = await tx.inventoryItem.create({ data: { code: `RG-${tag}`, name: `IT-RG ${tag}`, unit: 'kg' } });
  await tx.stockMovement.create({ data: { fiscalYearId: w.fy.id, createdById: w.userId, movementNumber: `SM-RG-${tag}`, date: at('11-12'), itemId: item.id,
    movementType: 'AdjustmentOut', quantity: 0, offsetAccountId: cost } });

  return {
    w, cost, accum, other, depOrphan, depLinked, jumped, old, disposed, negative, template, keyless, duplicateKey: key('05-31'), gOld, gNew, gFirst, gSecond, early, gReclass,
    aOld, aNew, aReclass, noStatus, settledOld, billA, billB, billFar, invoice,
  };
}

const rowsOf = (results: readonly RegistersAuditSectionResult[], section: string, key: string): RegistersAuditRow[] =>
  results.find((s) => s.id === section)!.rows.filter((r) => r.key === key);
const causesOf = (results: readonly RegistersAuditSectionResult[], section: string, key: string) => rowsOf(results, section, key).map((r) => r.cause).sort();
const rowOf = (results: readonly RegistersAuditSectionResult[], section: string, key: string, cause: string) =>
  rowsOf(results, section, key).find((r) => r.cause === cause);

d('registers audit (read-only)', () => {
  it('reports every fixture state in its section and writes nothing', async () => {
    await inRollback(async (tx) => {
      const totalOf = (rs: readonly RegistersAuditSectionResult[], key: string) => Number(rowsOf(rs, 'payment-requests', key)[0]?.amount ?? 0);
      const before = await runRegistersAudit(tx, { only: ['payment-requests'], now: NOW });
      const f = await buildWorld(tx);

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runRegistersAudit(tx, { now: NOW });
      expect(results.map((s) => [s.id, s.unavailable, s.failed])).toEqual(results.map((s) => [s.id, null, null]));
      const find = (section: string, key: string, cause: string) => rowOf(results, section, key, cause);

      // asset-schedule: the old month rule leaves February, April and June empty.
      expect(causesOf(results, 'asset-schedule', f.jumped.id)).toEqual(['duplicate-month', 'missing-month', 'total-differs', 'unposted-locked-month']);
      expect(find('asset-schedule', f.jumped.id, 'missing-month')?.detail).toBe(`Active: 3 month(s) without an entry: ${Y}-02, ${Y}-04, ${Y}-06`);
      expect(find('asset-schedule', f.jumped.id, 'duplicate-month')?.detail)
        .toBe(`Active: 3 month(s) with several entries: ${Y}-03, ${Y}-05, ${Y}-07; 1 of these 6 entries posted`);
      expect(find('asset-schedule', f.jumped.id, 'total-differs')?.amount).toBe('-0.01');
      expect(find('asset-schedule', f.jumped.id, 'unposted-locked-month')?.amount).toBe('1000000.00');
      expect(find('asset-schedule', f.old.id, 'unposted-without-year')?.amount).toBe('1200000.00');
      expect(causesOf(results, 'asset-schedule', f.disposed.id)).toEqual(['month-out-of-range', 'unposted-locked-month', 'zero-amount']);
      expect(find('asset-schedule', f.disposed.id, 'zero-amount')?.detail).toBe('Disposed: 3 entry(ies) of 0, 0 posted');

      // asset-gl: the old asset is not in the ledger, the doubled March journal is.
      const cost = find('asset-gl', f.cost, 'cost-differs-from-gl');
      expect(cost?.amount).toBe('-1200000.00');
      expect(cost?.detail).toBe('ledger 6000000.00, cost of Active assets 7200000.00; assets Disposed without a journal 900.00');
      expect(find('asset-gl', f.accum, 'accumulated-differs-from-gl')?.amount).toBe('1000000.00');
      expect(causesOf(results, 'asset-gl', f.old.id)).toEqual(['acquired-before-first-year']);
      expect(causesOf(results, 'asset-gl', f.disposed.id)).toEqual(['disposed-without-journal']);
      expect(find('asset-gl', f.disposed.id, 'disposed-without-journal')?.detail).toContain('2 unposted month(s) up to the disposal');
      expect(find('asset-gl', f.negative.id, 'salvage-above-cost')?.amount).toBe('50.00');
      expect(causesOf(results, 'asset-gl', f.other)).toEqual(['asset-account-outside-role', 'cost-differs-from-gl']);
      expect(causesOf(results, 'asset-gl', f.jumped.id)).toEqual([]);

      // depreciation-orphans.
      expect(find('depreciation-orphans', f.depOrphan.id, 'journal-without-entry')?.detail).toContain(`same narration: ${f.depLinked.entryNumber}`);
      expect(causesOf(results, 'depreciation-orphans', f.depLinked.id)).toEqual([]);
      expect(causesOf(results, 'depreciation-orphans', f.negative.depreciationEntries[0]!.id)).toEqual(['posted-without-journal']);

      // recurring.
      const missed = rowsOf(results, 'recurring', f.template.id).filter((r) => r.cause === 'due-without-journal').map((r) => r.date);
      expect(missed).toEqual([`${Y}-02-28`, `${Y}-04-30`, `${Y}-06-30`]);
      expect(find('recurring', f.template.id, 'backlog-needs-confirmation')?.amount).toBe('500.00');
      expect(find('recurring', f.template.id, 'next-run-skips-month')?.detail).toContain(`next run ${Y}-07-31 jumps over ${Y}-06-30`);
      expect(find('recurring', f.template.id, 'template-on-register-account')?.detail).toContain('(ACCUM_DEPRECIATION)');
      expect(causesOf(results, 'recurring', f.template.id)).toContain('day-of-month-29-31');
      expect(causesOf(results, 'recurring', f.duplicateKey)).toEqual(['duplicate-source-key']);
      expect(find('recurring', f.keyless.id, 'journal-without-key')?.who).toBe(f.template.name);

      // guarantees: the move left the first guarantee on the old account; both accounts together agree.
      expect(find('guarantees', f.gFirst.id, 'completed-with-remainder')?.amount).toBe('700.00');
      expect(find('guarantees', f.gFirst.id, 'deposit-account-not-mapped-now')?.detail).toContain(`${f.gReclass.entryNumber} (${Y}-06-01)`);
      expect(causesOf(results, 'guarantees', f.gSecond.id)).toEqual(['settled-above-amount']);
      expect(find('guarantees', f.early.id, 'settled-before-deposit')?.date).toBe(`${Y}-02-01`);
      expect(find('guarantees', f.gOld, 'account-differs-from-gl')?.amount).toBe('-700.00');
      expect(find('guarantees', f.gNew, 'account-differs-from-gl')?.amount).toBe('700.00');
      expect(find('guarantees', f.gNew, 'account-differs-from-gl')?.detail).toContain(`reclassed by ${f.gReclass.entryNumber}`);

      // advances: the manual 50 is what 1.5.6 holds beyond the registers (-900 + 950).
      expect(causesOf(results, 'advances', f.noStatus.id)).toEqual(['paid-without-settlement-status']);
      expect(find('advances', f.settledOld.id, 'settled-on-former-account')?.detail).toContain(f.aReclass.entryNumber);
      const budi = find('advances', `kasbon budi ${tag.toLowerCase()}`, 'cash-book-advance');
      expect(budi?.amount).toBe('500.00');
      expect(budi?.detail).toContain('2 advance row(s), 1 returned row(s)');
      expect(find('advances', f.aOld, 'account-differs-from-gl')?.amount).toBe('-900.00');
      expect(find('advances', f.aNew, 'account-differs-from-gl')?.amount).toBe('950.00');

      // payment-requests.
      expect(totalOf(results, 'PENDING_FINANCE:VENDOR_PAYMENT') - totalOf(before, 'PENDING_FINANCE:VENDOR_PAYMENT')).toBe(5_000_000);
      expect(rowOf(results, 'payment-requests', 'OPEN:CASH_ADVANCE', 'settlement-in-progress')).toBeDefined();
      expect(find('payment-requests', f.billB.id, 'expense-month-differs')?.detail).toContain(`spent ${Y}-09-25 .. ${Y}-09-25, booked ${Y}-10-05`);
      expect(find('payment-requests', f.settledOld.id, 'settlement-year-differs')?.amount).toBe('400.00');
      expect(causesOf(results, 'payment-requests', `${f.billB.id}:${f.billA.id}`)).toEqual(['duplicate-bill-candidate']);
      expect(causesOf(results, 'payment-requests', `${f.billFar.id}:${f.billA.id}`)).toEqual([]);
      expect(causesOf(results, 'payment-requests', `${f.billA.id}:${f.invoice.id}`)).toEqual(['matches-purchase-invoice']);

      // register-accounts: per way in; the cash book rows whose account the server sets are apart.
      const use = (accountId: string) => rowsOf(results, 'register-accounts', `${f.w.userId}:${accountId}`).map((r) => [r.cause, r.amount]).sort();
      expect(use(f.aNew)).toEqual([['cash-book-advance-row', '700.00'], ['manual-journal', '50.00']]);
      expect(use(f.cost)).toEqual([['stock-movement', '0.00']]);
      expect(rowsOf(results, 'register-accounts', `${f.w.userId}:${f.aNew}`)[0]?.detail).toMatch(/\(EMPLOYEE_ADVANCE\): .*; role Admin, journal\.control: yes$/);

      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: f.w.fy.startDay });
      // The audit really ran read-only: the same transaction refuses a write (it aborts, then is rolled back).
      await expect(tx.$executeRaw`UPDATE accounts SET name = name WHERE id = ${f.cost}`).rejects.toThrow(/read-only/);
    });
  }, 120_000); // every section over the whole database, then the report routes

  it('reports a section as not available when the database lacks its column, and runs the others', async () => {
    await inRollback(async (tx) => {
      const w = await createReportWorld(tx, Y);
      const cost = await leaf(tx, 'ASET', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      const asset = await tx.fixedAsset.create({ data: {
        assetNumber: `FA-RG-${tag}-CLOSED`, name: 'IT-RG', category: 'IT', acquisitionDate: at('01-05'), acquisitionCost: 100, usefulLifeMonths: 1, bookValue: 100,
        assetAccountId: cost.id, depreciationAccountId: w.accounts.expense.id, accumulatedDepAccountId: cost.id, fiscalYearId: w.fy.id, createdBy: w.userId,
        depreciationEntries: { create: [{ seq: 1, periodDate: at('02-01'), amount: 100 }] },
      } });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      await tx.$executeRaw`ALTER TABLE payment_request_lines DROP COLUMN expense_date`;
      await tx.$executeRaw`ALTER TABLE recurring_templates DROP COLUMN last_error`;
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runRegistersAudit(tx, { only: ['asset-schedule', 'recurring', 'payment-requests'], now: NOW });
      expect(results.map((s) => [s.id, s.unavailable, s.failed])).toEqual([
        ['asset-schedule', null, null], ['recurring', ['recurring_templates.last_error'], null], ['payment-requests', ['payment_request_lines.expense_date'], null],
      ]);
      expect(causesOf(results, 'asset-schedule', asset.id)).toEqual(['unposted-closed-year']);
    });
  });

  it('expects the purchase month of an asset that is depreciated from it, and the month after on an older database', async () => {
    await inRollback(async (tx) => {
      const w = await createReportWorld(tx, Y);
      const cost = await leaf(tx, 'ASET', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING');
      const asset = (n: string, depreciationStart: string, months: string[]) => tx.fixedAsset.create({ data: {
        assetNumber: `FA-RG-${tag}-${n}`, name: 'IT-RG', category: 'IT', acquisitionDate: at('10-15'), acquisitionCost: 300, usefulLifeMonths: 3, bookValue: 300, depreciationStart,
        assetAccountId: cost.id, depreciationAccountId: w.accounts.expense.id, accumulatedDepAccountId: cost.id, fiscalYearId: w.fy.id, createdBy: w.userId,
        depreciationEntries: { create: months.map((m, i) => ({ seq: i + 1, periodDate: at(`${m}-01`), amount: 100 })) },
      } });
      const purchase = await asset('PM', 'PURCHASE_MONTH', [`${Y}-10`, `${Y}-11`, `${Y}-12`]);
      const late = await asset('PM-LATE', 'PURCHASE_MONTH', [`${Y}-11`, `${Y}-12`, `${Y + 1}-01`]);
      const next = await asset('NM', 'NEXT_MONTH', [`${Y}-11`, `${Y}-12`, `${Y + 1}-01`]);
      const months = async (id: string) => {
        const results = await runRegistersAudit(tx, { only: ['asset-schedule'], now: NOW });
        return causesOf(results, 'asset-schedule', id).filter((c) => c.includes('month') && !c.startsWith('unposted'));
      };
      expect([await months(purchase.id), await months(late.id), await months(next.id)]).toEqual([[], ['missing-month', 'month-out-of-range'], []]);
      await tx.$executeRaw`ALTER TABLE fixed_assets DROP COLUMN depreciation_start`;
      expect([await months(purchase.id), await months(next.id)]).toEqual([['missing-month', 'month-out-of-range'], []]);
    });
  });
});
