/**
 * Integration test: the read-only audit of old ledger data (scripts/repair/e11-legacy-audit.ts, core in
 * services/audit/legacyAudit.ts) and the closed-year comparison (e11-closed-year-compare.ts; plan step 11,
 * PR-11.0a).
 *
 * Fixture years 2501 (closed) and 2524 (open), created inside one rollback transaction. The states the audit
 * looks for come from older code, so journals and ledger rows are written directly, with their created_at and
 * cancelled_at around the close of 2501. The audit runs after SET TRANSACTION READ ONLY, so a write by a
 * section would fail the test. Assertions are limited to fixture rows, or compare with a run before them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { createFiscalYear } from '../helpers/periodFixture';
import { leaf } from '../helpers/reportFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { runLegacyAudit, type LegacyAuditResult } from '../../services/audit/legacyAudit';
import { READINESS_CHECK_IDS } from '../../services/audit/legacyAuditLedger';
import { closedYearSnapshotCsv, compareWithSnapshot, comparisonExitCode, parseClosedYearSnapshot } from '../../services/audit/legacyClosedYearCompare';
import { takeClosedYearSnapshot } from '../../services/audit/legacyClosedYears';

const [CLOSED, OPEN] = [2501, 2524];
const NOW = new Date(`${OPEN}-12-20T03:00:00.000Z`);
const [BEFORE, CLOSED_AT, AFTER] = ['2501-12-01', '2502-01-31', '2502-03-01'].map((day) => new Date(`${day}T00:00:00.000Z`)) as [Date, Date, Date];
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
const at = (day: string) => new Date(`${day}T00:00:00.000Z`);

interface JournalInput {
  fy: FiscalYear;
  day: string;
  amount: number;
  debit: string;
  credit: string;
  partyId?: string;
  createdAt?: Date;
  cancelledAt?: Date;
  status?: 'Submitted' | 'Cancelled' | 'Draft';
  /** Ledger rows: active (default), cancelled, or none. */
  ledger?: 'active' | 'cancelled' | 'none';
  /** Year stamped on the credit row, when it is not the journal's. */
  creditYear?: string;
}

async function createWorld(tx: Tx) {
  const user = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const closed = await createFiscalYear(tx, { year: CLOSED });
  await tx.fiscalYear.update({ where: { id: closed.id }, data: { isClosed: true, closedAt: CLOSED_AT } });
  const open = await createFiscalYear(tx, { year: OPEN });
  const [asset, revenue] = [(await leaf(tx, 'ASET', 'ASSET')).id, (await leaf(tx, 'PENDAPATAN', 'REVENUE')).id];
  let n = 0;
  const ledgerRows = (journalId: string, i: JournalInput) => tx.accountingLedgerEntry.createMany({ data: [
    { accountId: i.debit, debit: i.amount, credit: 0, fiscalYearId: i.fy.id }, { accountId: i.credit, debit: 0, credit: i.amount, fiscalYearId: i.creditYear ?? i.fy.id },
  ].map((r) => ({
    ...r, date: at(i.day), partyId: r.debit > 0 ? i.partyId : undefined, referenceType: 'JournalEntry', referenceId: journalId, isCancelled: i.ledger === 'cancelled', createdAt: i.createdAt ?? BEFORE,
  })) });
  const journal = async (i: JournalInput) => {
    const je = await tx.journalEntry.create({ data: {
      entryNumber: `JV-LA-${tag}-${++n}`, date: at(i.day), status: i.status ?? 'Submitted', fiscalYearId: i.fy.id, createdBy: user.id,
      createdAt: i.createdAt ?? BEFORE, cancelledAt: i.cancelledAt,
      items: { create: [{ accountId: i.debit, debit: i.amount, credit: 0, partyId: i.partyId }, { accountId: i.credit, debit: 0, credit: i.amount }] },
    } });
    if (i.ledger !== 'none') await ledgerRows(je.id, i);
    return je;
  };
  return { userId: user.id, closed, open, asset, revenue, journal, ledgerRows };
}

type World = Awaited<ReturnType<typeof createWorld>>;

/** One old state per cause of closed-year-changes, readiness and class-forecast. */
async function oldLedgerData(tx: Tx, w: World) {
  const lines = { debit: w.asset, credit: w.revenue };
  const inClosed = { fy: w.closed, day: `${CLOSED}-06-10`, ...lines };
  const inOpen = { fy: w.open, day: `${OPEN}-02-10`, ...lines };
  const role = async (name: string) => (await tx.systemAccountMapping.findFirstOrThrow({ where: { role: name }, orderBy: { sortOrder: 'asc' } })).accountId;
  const [ar, inventory, cash, fixedAsset] = [await role('AR'), await role('INVENTORY'), await role('CASH'), await role('FIXED_ASSET')];
  const party = await tx.party.create({ data: { name: `IT-LA Customer ${tag}`, partyType: 'Customer', receivableOutstanding: 7, outstandingAmount: 7 } });

  const base = await w.journal({ ...inClosed, amount: 100 });
  const cancelledLater = await w.journal({ ...inClosed, amount: 40, status: 'Cancelled', cancelledAt: AFTER, ledger: 'cancelled' });
  const createdLater = await w.journal({ ...inClosed, amount: 30, createdAt: AFTER });
  await w.ledgerRows(base.id, { ...inClosed, amount: 5, createdAt: AFTER });
  await w.journal({ ...inClosed, amount: 3, status: 'Cancelled', ledger: 'cancelled' });
  // Dated in the open year, booked to the closed one after its close; and one row of an open-year journal stamped with it.
  const misbooked = await w.journal({ ...inOpen, fy: w.closed, amount: 20, createdAt: AFTER });
  const strayRow = await w.journal({ ...inOpen, amount: 11, createdAt: AFTER, creditYear: w.closed.id });

  const staleClosed = await w.journal({ ...inClosed, amount: 2, status: 'Cancelled', cancelledAt: BEFORE });
  const stale = await w.journal({ ...inOpen, amount: 60, status: 'Cancelled' });
  const staleCash = await w.journal({ ...inOpen, debit: cash, amount: 61, status: 'Cancelled' });
  const noLedger = await w.journal({ ...inOpen, amount: 70, ledger: 'none' });
  // An old cancel pair of a document that is not an STT.
  const pair = await w.journal({ ...inOpen, amount: 9, status: 'Cancelled' });
  await tx.journalEntry.update({ where: { id: (await w.journal({ ...inOpen, amount: 9 })).id }, data: { entryNumber: `${pair.entryNumber}-CXL` } });
  await w.journal({ ...inOpen, debit: ar, amount: 80, partyId: party.id });
  await w.journal({ ...inOpen, debit: inventory, amount: 90 });
  await w.journal({ ...inOpen, debit: fixedAsset, amount: 95 });
  await tx.account.update({ where: { id: w.asset }, data: { balance: 1 } });
  return { base, cancelledLater, createdLater, misbooked, strayRow, staleClosed, stale, staleCash, noLedger, party, inventory, fixedAsset };
}

/** Two items (one with a ValuationBaseline), an active and two cancelled invoices, and their queue rows and journals. */
async function oldCogsQueue(tx: Tx, w: World, partyId: string) {
  const item = (n: string) => tx.inventoryItem.create({ data: { code: `LA-${n}-${tag}`, name: `IT-LA ${n}`, unit: 'kg', averageCost: 12 } });
  const [plain, valued] = [await item('A'), await item('B')];
  const base = { fiscalYearId: w.open.id, createdById: w.userId };
  const revaluation = (n: string, itemId: string, data: { referenceType: string; journalEntryId?: string }) => tx.stockMovement.create({ data: {
    ...base, ...data, movementNumber: `SM-LA-${tag}-${n}`, date: at(`${OPEN}-03-01`), itemId, movementType: 'Revaluation', quantity: 0,
  } });
  await revaluation('B', valued.id, { referenceType: 'ValuationBaseline' });
  const invoice = async (n: string, itemId: string, status: 'Submitted' | 'Cancelled', queueStatus: string) => {
    const si = await tx.salesInvoice.create({ data: {
      invoiceNumber: `SI-LA-${tag}-${n}`, date: at(`${OPEN}-02-01`), partyId, status, grandTotal: 100, outstanding: 0, fiscalYearId: w.open.id, createdBy: w.userId,
      items: { create: [{ accountId: w.revenue, itemName: n, quantity: 10, unit: 'kg', rate: 10, amount: 100 }] },
    }, include: { items: true } });
    const queue = await tx.cogsBackfillQueue.create({ data: {
      salesInvoiceId: si.id, salesInvoiceItemId: si.items[0]!.id, inventoryItemId: itemId, qtyPending: queueStatus === 'Settled' ? 0 : 4, qtyOriginal: 10, costAtSale: 10, status: queueStatus, fiscalYearId: w.open.id,
    } });
    return queue.id;
  };
  const queues = {
    post: await invoice('POST', plain.id, 'Submitted', 'Pending'), pre: await invoice('PRE', valued.id, 'Submitted', 'PartiallySettled'),
    settled: await invoice('SETTLED', plain.id, 'Submitted', 'Settled'), cancelled: await invoice('CXL', plain.id, 'Cancelled', 'Settled'),
    cancelledPending: await invoice('CXL-PEND', plain.id, 'Cancelled', 'Pending'), cancelledPart: await invoice('CXL-PART', plain.id, 'Cancelled', 'PartiallySettled'),
    cancelledClosed: await invoice('CXL-DONE', plain.id, 'Cancelled', 'Cancelled'),
  };
  const settle = async (fy: FiscalYear, day: string, queueIds: string[], backed = false) => {
    const je = await w.journal({ fy, day, debit: w.asset, credit: w.revenue, amount: 6 * queueIds.length });
    await tx.cogsBackfillSettlement.createMany({ data: queueIds.map((queueId) => ({
      queueId, qtySettled: 6, costAtSettle: 11, differential: 6, journalEntryId: je.id, triggerSource: 'StockMovement',
    })) });
    if (backed) await revaluation(je.entryNumber, plain.id, { referenceType: 'LegacyCogsSettle', journalEntryId: je.id });
    return je.id;
  };
  const journals = {
    unbacked: await settle(w.open, `${OPEN}-04-01`, [queues.cancelled]), backed: await settle(w.open, `${OPEN}-04-02`, [queues.cancelled], true),
    closedYear: await settle(w.closed, `${CLOSED}-04-01`, [queues.cancelled]), shared: await settle(w.open, `${OPEN}-04-03`, [queues.cancelled, queues.settled]),
    valid: await settle(w.open, `${OPEN}-04-04`, [queues.settled]),
  };
  return { queues, journals };
}

const rowsOf = (r: LegacyAuditResult, section: string) => r.sections.find((s) => s.id === section)!.rows;
const find = (r: LegacyAuditResult, section: string, key: string, cause?: string) => rowsOf(r, section).filter((x) => x.key === key && (!cause || x.cause === cause));
const causes = (r: LegacyAuditResult, section: string, key: string) => find(r, section, key).map((x) => x.cause).sort();

/** Rows per table of the whole database. */
const tableCounts = (tx: Tx) => tx.$queryRaw<{ name: string; n: string }[]>`
  SELECT tablename::text AS name, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', tablename), false, true, '')))[1]::text AS n
    FROM pg_tables WHERE schemaname = current_schema() ORDER BY 1`;

d('audit of old ledger data (read-only)', () => {
  it('finds every old state in its section and writes nothing', async () => {
    await inRollback(async (tx) => {
      const before = await runLegacyAudit(tx, { only: ['readiness', 'sales-totals'], now: NOW });
      const w = await createWorld(tx);
      const f = await oldLedgerData(tx, w);
      const { queues, journals } = await oldCogsQueue(tx, w, f.party.id);
      // The CHECK refuses the old document; put back without validating it, as the migration did.
      await tx.$executeRaw`ALTER TABLE quotations DROP CONSTRAINT quotations_grand_total_nonneg_check`;
      await tx.quotation.create({ data: {
        quotationNumber: `QT-LA-${tag}`, date: at(`${OPEN}-02-01`), validUntil: at(`${OPEN}-03-01`), partyId: f.party.id, subtotal: -10, grandTotal: -10,
        fiscalYearId: w.open.id, createdBy: w.userId,
      } });
      await tx.$executeRaw`ALTER TABLE quotations ADD CONSTRAINT quotations_grand_total_nonneg_check CHECK (grand_total >= 0) NOT VALID`;

      const counts = await tableCounts(tx);
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const r = await runLegacyAudit(tx, { now: NOW });
      expect(r.sections.map((s) => [s.id, s.unavailable, s.failed])).toEqual(r.sections.map((s) => [s.id, null, null]));
      expect(await tableCounts(tx)).toEqual(counts);

      // closed-year-snapshot. At the close: 100 + 40 (cancelled later) + 2 + 6; now: 100 + 5 + 30 + 20 + 2 + 6, and the stray credit of 11.
      const year = r.snapshot!.years.find((y) => y.fiscalYearId === w.closed.id)!;
      const amounts = (side: typeof year.now) => [w.asset, w.revenue].map((id) => side.find((a) => a.accountId === id)).map((a) => [a?.debit.toFixed(2), a?.credit.toFixed(2)]);
      expect(amounts(year.atClose!)).toEqual([['148.00', '0.00'], ['0.00', '148.00']]);
      expect(amounts(year.now)).toEqual([['163.00', '0.00'], ['0.00', '174.00']]);
      expect(find(r, 'closed-year-snapshot', w.closed.id).map((x) => [x.cause, x.count, x.amount])).toEqual([['year-now', 2, '163.00'], ['year-at-close', 2, '148.00']]);
      expect(find(r, 'closed-year-snapshot', `${w.closed.id}/${w.asset}`)[0]).toMatchObject({ cause: 'account-changed-since-close', amount: '15.00' });

      // closed-year-changes.
      const change = (id: string) => find(r, 'closed-year-changes', id).map((x) => [x.cause, x.amount]);
      expect(change(f.base.id)).toEqual([['ledger-created-after-close', '5.00']]);
      expect(change(f.cancelledLater.id)).toEqual([['cancelled-after-close', '40.00']]);
      expect(change(f.createdLater.id)).toEqual([['created-after-close', '30.00']]);
      expect(change(f.misbooked.id)).toEqual([['post-close-misbooked', '20.00']]);
      expect(find(r, 'closed-year-changes', f.misbooked.id)[0]!.detail).toContain(`dated in open year ${w.open.name}, profit effect 20.00 in the closed year`);
      expect(change(f.strayRow.id)).toEqual([['created-after-close', '11.00']]);
      expect(find(r, 'closed-year-changes', w.closed.id)[0]).toMatchObject({ cause: 'cancelled-rows-undated', count: 2, amount: '3.00' });
      expect(change(f.stale.id)).toEqual([]);

      // readiness: every check ran, and found what the fixture added.
      expect(rowsOf(r, 'readiness').filter((x) => x.key === 'failed')).toEqual([]);
      expect(rowsOf(r, 'readiness').filter((x) => x.key === 'total').map((x) => x.cause)).toEqual([...READINESS_CHECK_IDS]);
      const ready = (cause: string, key: string) => find(r, 'readiness', key, cause)[0];
      const delta = (cause: string, key: string) => Number(ready(cause, key)?.amount ?? 0) - Number(find(before, 'readiness', key, cause)[0]?.amount ?? 0);
      expect(ready('ale-vs-journal', `cancelled-active-ale/${w.open.name}/open`)).toMatchObject({ count: 2, amount: '242.00' });
      expect(ready('ale-vs-journal', `cancelled-active-ale/${w.closed.name}/closed`)).toMatchObject({ count: 1, amount: '4.00' });
      expect(ready('ale-vs-journal', `no-ledger/${w.open.name}/open`)).toMatchObject({ count: 1, amount: '140.00' });
      expect(ready('ale-fiscal-year', `${w.closed.name}/${w.open.name}`)).toMatchObject({ count: 2 });
      expect(ready('stored-balance-drift', w.asset)).toBeDefined();
      expect(delta('inventory-vs-gl', f.inventory)).toBe(90);
      expect(ready('party-ar', f.party.id)?.amount).toBe('80.00');
      expect(ready('party-drift', f.party.id)?.amount).toBe('7.00');
      expect(delta('register-fixed-assets', f.fixedAsset)).toBe(95);

      // class-forecast: one ledger row or one year in a closed year is enough for closed-year.
      const forecast = (cls: string, key: string) => find(r, 'class-forecast', key, cls)[0]?.count;
      expect(forecast('repair', `e11-ale-stale-void/cancelled-active-ale/${w.open.name}`)).toBe(1);
      expect(forecast('review', `e11-ale-stale-void/cancelled-active-ale/${w.open.name}`)).toBe(1);
      expect(forecast('review', `e11-ale-stale-void/legacy-cxl-other/${w.open.name}`)).toBe(1);
      expect(forecast('closed-year', `e11-ale-stale-void/cancelled-active-ale/${w.closed.name}`)).toBe(1);
      expect(forecast('repair', `e11-ale-resync/no-ledger/${w.open.name}`)).toBe(1);
      expect(forecast('closed-year', `e11-fiscal-year-retag/fiscal-year-differs/${w.closed.name}`)).toBe(2);

      // cogs-queue.
      const cogs = (id: string) => causes(r, 'cogs-queue', id);
      expect([cogs(queues.post), cogs(queues.pre), cogs(queues.settled)]).toEqual([['open-post-baseline'], ['open-pre-baseline'], []]);
      // Of a cancelled invoice only Pending and PartiallySettled are open, as 11.I1 counts them.
      expect([cogs(queues.cancelledPending), cogs(queues.cancelledPart), cogs(queues.cancelled), cogs(queues.cancelledClosed)])
        .toEqual([['cancelled-open'], ['cancelled-open'], ['cancelled-settled'], []]);
      expect(find(r, 'cogs-queue', queues.post)[0]!.amount).toBe('8.00');
      expect([cogs(journals.unbacked), cogs(journals.backed), cogs(journals.closedYear), cogs(journals.shared), cogs(journals.valid)])
        .toEqual([['cancelled-jv-unbacked'], ['cancelled-jv-backed'], ['cancelled-jv-closed-year'], ['cancelled-jv-shared'], []]);
      expect(find(r, 'cogs-queue', journals.shared)[0]!.amount).toBe('6.00');

      // sales-totals.
      const quotations = (x: LegacyAuditResult) => find(x, 'sales-totals', 'quotations')[0]!;
      expect(rowsOf(r, 'sales-totals').map((x) => x.key)).toEqual(['sales_invoices', 'quotations', 'sales_orders', 'proforma_invoices']);
      expect(quotations(r)).toMatchObject({ cause: 'not-validated', count: quotations(before).count! + 1 });

      // The audit really ran read-only: the same transaction refuses a write.
      await expect(tx.$executeRaw`UPDATE accounts SET name = name WHERE id = ${w.asset}`).rejects.toThrow(/read-only/);
    });
  }, 120_000);

  it('forecasts a journal stamped with two wrong years as one journal with its whole amount', async () => {
    await inRollback(async (tx) => {
      const w = await createWorld(tx);
      // No fiscal year covers 2510; the debit row is stamped 2501, the credit row 2524.
      await w.journal({ fy: w.closed, day: '2510-03-01', debit: w.asset, credit: w.revenue, amount: 500, creditYear: w.open.id });
      const r = await runLegacyAudit(tx, { only: ['class-forecast'], now: NOW });
      const own = rowsOf(r, 'class-forecast').filter((x) => x.document === 'e11-fiscal-year-retag' && [w.closed.name, w.open.name].some((n) => x.fiscalYear?.includes(n)));
      expect(own.map((x) => [x.cause, x.fiscalYear, x.count, x.amount])).toEqual([['closed-year', [w.closed.name, w.open.name].sort().join(' + '), 1, '500.00']]);
    });
  }, 120_000);
});

d('closed-year comparison', () => {
  it('passes an unchanged book, fails a changed closed year, and reports a reopened year apart', async () => {
    await inRollback(async (tx) => {
      const w = await createWorld(tx);
      await tx.fiscalYear.update({ where: { id: w.open.id }, data: { isClosed: true, closedAt: AFTER } });
      const lines = { debit: w.asset, credit: w.revenue };
      const first = await w.journal({ ...lines, fy: w.closed, day: `${CLOSED}-06-10`, amount: 100 });
      const second = await w.journal({ ...lines, fy: w.open, day: `${OPEN}-06-10`, amount: 50 });
      const file = parseClosedYearSnapshot(closedYearSnapshotCsv(await takeClosedYearSnapshot(tx)));
      const compare = async () => {
        const years = await compareWithSnapshot(tx, file);
        const of = (id: string) => years.find((y) => y.fiscalYearId === id)!;
        return { exit: comparisonExitCode(years), closed: of(w.closed.id), open: of(w.open.id) };
      };

      expect(await compare()).toMatchObject({ exit: 0, closed: { verdict: 'identical' }, open: { verdict: 'identical' } });

      // Reopened and closed again, with a posting changed in between.
      await tx.fiscalYearEvent.create({ data: {
        fiscalYearId: w.open.id, action: 'reopen', userId: w.userId, reason: 'uji buka ulang', createdAt: new Date(Date.parse(file.takenAt) + 1000),
      } });
      await tx.fiscalYear.update({ where: { id: w.open.id }, data: { closedAt: new Date(AFTER.getTime() + 1000) } });
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: second.id }, data: { isCancelled: true } });
      const reopened = await compare();
      expect(reopened).toMatchObject({ exit: 0, closed: { verdict: 'identical' }, open: { verdict: 'reopened' } });
      expect(reopened.open.note).toContain('uji buka ulang');
      expect(reopened.open.now).toHaveLength(2);

      // The year that stayed closed.
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: first.id, debit: 100 }, data: { debit: 99 } });
      const changed = await compare();
      expect(changed).toMatchObject({ exit: 1, closed: { verdict: 'changed' }, open: { verdict: 'reopened' } });
      expect(changed.closed.now.map((x) => [x.accountId, x.before.debit.toFixed(2), x.after.debit.toFixed(2)])).toEqual([[w.asset, '100.00', '99.00']]);
    });
  }, 120_000);
});
