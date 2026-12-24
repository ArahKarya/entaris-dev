/**
 * Integration test of scripts/repair/e11-sales-total-validate.ts (E4-R12, PR-11.S5), fixture year 2508.
 *
 * VALIDATE CONSTRAINT is transactional: every case runs in a rolled-back transaction, and the last one
 * finds the constraints of the database NOT VALID as before. The script reads whole tables and has no
 * scope: PostgreSQL validates a table, not a fixture. On a database of migrations, loose SQL and seed
 * the only negative documents are the fixture's, because the constraints refuse new ones.
 *
 * Plan §1 rule 9: (a), (b), (c), (d) and (h) have their own case. (e) closed years, (g) reports and (i)
 * parties and registers cannot be affected, because the apply writes no row but audit rows; the first
 * case asserts exactly that, for every table. (f) there is no undo: nothing is changed that could be
 * restored; the case asserts the refusal, and that the approval cannot be used twice.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import proformaRouter from '../../routes/proformaInvoices';
import quotationsRouter from '../../routes/quotations';
import salesRouter from '../../routes/sales';
import salesOrdersRouter from '../../routes/salesOrders';
import { checkRequiredConstraints } from '../../routes/health/schemaGuards';
import { salesTotalValidateScript as script } from '../../scripts/repair/e11-sales-total-validate';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { runSalesPaymentAudit } from '../../services/audit/salesPaymentAudit';
import { findCheckConstraints } from '../../services/checkConstraints';
import { RepairBatchError } from '../../services/repair/repairBatch';
import { SALES_DOC_TOTAL_CONSTRAINTS, type SalesDocTable } from '../../services/salesDocTotals';
import { systemAccounts } from '../../services/systemAccounts';
import { createCapUser } from '../helpers/rbacFixture';
import { legacyCogsQueue, legacyJournal, negativeDocument, type LegacyJournalInput } from '../helpers/repairFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertDryRunWritesNothing, assertRepairIdempotent, runRepairInTx, type Decisions, type DryRunResult } from '../helpers/repairRun';
import { createSalesFlowWorld, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2508;
const DAY = `${Y}-05-20`;
const NOW = new Date(`${Y}-06-15T03:00:00Z`);
const TABLES: readonly SalesDocTable[] = SALES_DOC_TOTAL_CONSTRAINTS.map((c) => c.table);
const OTHERS = TABLES.filter((t) => t !== 'sales_invoices');

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

async function inWorld(fn: (tx: Tx, w: SalesFlowWorld) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await fn(tx, await createSalesFlowWorld(tx, Y));
      throw new RollbackSentinel();
    }, { timeout: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

/** Tables whose total constraint is validated, in the order of SALES_DOC_TOTAL_CONSTRAINTS. */
async function validated(tx: Pick<Tx, '$queryRaw'>): Promise<SalesDocTable[]> {
  const found = await findCheckConstraints(tx, TABLES);
  return SALES_DOC_TOTAL_CONSTRAINTS.filter((c) => found.some((f) => f.name === c.name && f.validated)).map((c) => c.table);
}

const negative = (tx: Tx, w: SalesFlowWorld, table: SalesDocTable, total = -500_000): Promise<string> =>
  negativeDocument(tx, { fyId: w.fyId, userId: w.userId }, table, { partyId: w.customer.id, day: DAY, total });

const dryRun = (tx: Tx, decisions?: Decisions): Promise<DryRunResult> => runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions }, tx);
const classes = ({ plan }: DryRunResult) => Object.fromEntries(plan.rows.map((r) => [r.key, `${r.cls} ${r.cause}`]));
const allOf = (text: string, tables = TABLES) => Object.fromEntries(tables.map((t) => [`CHECK-${t}`, text]));
const statuses = (outcomes: readonly { key: string; status: string }[]) => Object.fromEntries(outcomes.map((o) => [o.key, o.status]));

/** Documents the audit 8.0a lists with a negative total. */
async function auditedNegatives(tx: Tx): Promise<string[]> {
  const [section] = await runSalesPaymentAudit(tx, { only: ['sales-totals'] });
  expect(section.failed).toBeNull();
  return section.rows.filter((r) => r.cause === 'negative-total').map((r) => r.key).sort();
}

d('e11-sales-total-validate (E4-R12, PR-11.S5)', () => {
  it('a new database: the dry run writes nothing (a), the apply validates the four tables and writes audit rows only (b, e, g, i)', async () => {
    await inWorld(async (tx) => {
      expect(await checkRequiredConstraints()).toMatchObject({ status: 'warning', count: 4 });
      const found = await assertDryRunWritesNothing(script, { now: NOW }, tx);
      expect(classes(found)).toEqual(allOf('repair not-validated'));
      expect(found.plan.rows[0]).toMatchObject({ action: 'validate', detail: { convalidated: 'no', negative_documents: 0 } });
      expect(found.manifest.approvalHash).not.toBeNull();
      expect(await validated(tx)).toEqual([]);

      // Counts the rows this apply writes in every table, audit_trail left out.
      await assertRepairIdempotent(script, { now: NOW }, tx);
      expect(await validated(tx)).toEqual(TABLES);
      expect(await checkRequiredConstraints()).toMatchObject({ status: 'ok', count: 0, details: [] });
      expect(await auditedNegatives(tx)).toEqual([]);

      const items = await tx.auditLog.findMany({ where: { entityType: 'DatabaseConstraint' } });
      expect(items.map((i) => i.entityId).sort()).toEqual(SALES_DOC_TOTAL_CONSTRAINTS.map((c) => c.name).sort());
      for (const i of items) {
        expect(i).toMatchObject({ action: 'validate', via: 'repair', newValues: { validated: true }, oldValues: { validated: false } });
        expect(i.viaMeta).toMatchObject({ script: script.name, approvedBy: 'Akuntan Uji', approvalRef: 'MEMO-UJI-1' });
      }
    });
  });

  it('a second apply changes nothing (c): a validated table has no row', async () => {
    await inWorld(async (tx) => {
      await runRepairInTx(script, { mode: 'apply', now: NOW, approved: await dryRun(tx) }, tx);
      expect((await dryRun(tx)).plan.rows).toEqual([]);
      await assertRepairIdempotent(script, { now: NOW }, tx);
      expect(await tx.auditLog.count({ where: { entityType: 'DatabaseConstraint' } })).toBe(4);
      expect(await validated(tx)).toEqual(TABLES);
    });
  });

  it('an active negative Invoice holds back sales_invoices only; cancelled from the menu, the next dry run offers the table', async () => {
    await inWorld(async (tx, w) => {
      const id = await negative(tx, w, 'sales_invoices');
      expect(await auditedNegatives(tx)).toEqual([id]);

      const found = await dryRun(tx);
      expect(classes(found)).toEqual({
        ...allOf('repair not-validated', OTHERS), 'CHECK-sales_invoices': 'review negative-documents', [`DOC-sales_invoices-${id}`]: 'review negative-total',
      });
      const { invoiceNumber } = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
      const row = found.plan.rows.find((r) => r.key === `DOC-sales_invoices-${id}`);
      expect(row).toMatchObject({ yearClosed: false, detail: { document: invoiceNumber, date: DAY, table: 'sales_invoices' } });
      expect(row?.detail.party).toContain('IT-SF Customer');
      expect(row?.amount?.toFixed(2)).toBe('-500000.00');
      expect(found.plan.rows.find((r) => r.key === 'CHECK-sales_invoices')?.detail.negative_documents).toBe(1);

      const run = await runRepairInTx(script, { mode: 'apply', now: NOW, approved: found }, tx);
      expect(statuses(run.outcomes)).toEqual(allOf('applied', OTHERS));
      expect(await validated(tx)).toEqual(OTHERS);
      expect(await checkRequiredConstraints()).toMatchObject({
        status: 'warning', count: 1, details: [{ table: 'sales_invoices', name: 'sales_invoices_grand_total_nonneg_check', problem: 'not-validated' }],
      });

      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancel = await callRoute(salesRouter, 'post', '/:id/cancel', { ...canceller, params: { id }, body: { reason: 'invoice lama negatif' } });
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);

      const again = await dryRun(tx);
      expect(classes(again)).toEqual({ 'CHECK-sales_invoices': 'repair not-validated' });
      await runRepairInTx(script, { mode: 'apply', now: NOW, approved: again }, tx);
      expect(await validated(tx)).toEqual(TABLES);
      expect(await checkRequiredConstraints()).toMatchObject({ status: 'ok' });
      expect(await auditedNegatives(tx)).toEqual([]);
    });
  });

  it('a negative document is found in each of the four tables, and none of them is validated', async () => {
    await inWorld(async (tx, w) => {
      const ids: string[] = [];
      for (const table of TABLES) ids.push(await negative(tx, w, table));
      const found = await dryRun(tx);
      expect(classes(found)).toEqual({
        ...allOf('review negative-documents'), ...Object.fromEntries(TABLES.map((t, i) => [`DOC-${t}-${ids[i]}`, 'review negative-total'])),
      });
      const run = await runRepairInTx(script, { mode: 'apply', now: NOW, approved: found }, tx);
      expect(run.outcomes).toEqual([]);
      expect(await validated(tx)).toEqual([]);
    });
  });

  /** The DOC- rows of a dry run by table. */
  const documentRows = ({ plan }: DryRunResult) => new Map(plan.rows.filter((r) => r.key.startsWith('DOC-')).map((r) => [r.detail.table, r]));

  it('a negative Invoice of a closed year is `closed-year`: no menu and no hand correction, and its table stays not validated', async () => {
    await inWorld(async (tx, w) => {
      const ids = new Map<SalesDocTable, string>();
      for (const table of TABLES) ids.set(table, await negative(tx, w, table));
      await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed: true } });
      const invoice = () => tx.salesInvoice.findUniqueOrThrow({ where: { id: ids.get('sales_invoices') } });
      const before = await invoice();

      const found = await dryRun(tx);
      const rows = documentRows(found);
      expect(rows.get('sales_invoices')).toMatchObject({ cls: 'closed-year', action: 'leave', cause: 'negative-total', yearClosed: true });
      expect(rows.get('sales_invoices')?.detail.way_out).toMatch(/closed fiscal year.*stays NOT VALID/);
      expect(rows.get('sales_invoices')?.detail.way_out).not.toMatch(/menu|MIGRATION|correct/i);
      expect(found.plan.rows.find((r) => r.key === 'CHECK-sales_invoices')).toMatchObject({ cls: 'review', cause: 'negative-documents' });

      // The menu refuses the Invoice as the row says. The other documents have no journal: their row
      // sends them to the menu, and the menu takes them.
      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancel = (router: Parameters<typeof callRoute>[0], method: 'post' | 'patch', table: SalesDocTable) =>
        callRoute(router, method, '/:id/cancel', { ...canceller, params: { id: ids.get(table)! }, body: { reason: 'total negatif' } });
      expect(await cancel(salesRouter, 'post', 'sales_invoices')).toMatchObject({ status: 400, body: { code: 'PERIOD_CLOSED' } });
      for (const [table, router, method] of [
        ['quotations', quotationsRouter, 'patch'], ['sales_orders', salesOrdersRouter, 'post'], ['proforma_invoices', proformaRouter, 'patch'],
      ] as const) {
        expect(rows.get(table)).toMatchObject({ cls: 'review', action: 'cancel-document', yearClosed: true });
        expect(rows.get(table)?.detail.way_out).toContain('cancel it from its menu');
        expect((await cancel(router, method, table)).status, table).toBe(200);
      }

      const again = await dryRun(tx);
      expect(classes(again)).toEqual({
        ...allOf('repair not-validated', OTHERS), 'CHECK-sales_invoices': 'review negative-documents',
        [`DOC-sales_invoices-${ids.get('sales_invoices')}`]: 'closed-year negative-total',
      });
      const run = await runRepairInTx(script, { mode: 'apply', now: NOW, approved: again }, tx);
      expect(statuses(run.outcomes)).toEqual(allOf('applied', OTHERS));
      expect(await validated(tx)).toEqual(OTHERS);
      expect(await invoice()).toEqual(before);
    });
  });

  it('a negative Invoice on or before the period lock date is `period-locked`, and open again once the lock moves back', async () => {
    await inWorld(async (tx, w) => {
      const id = await negative(tx, w, 'sales_invoices');
      const key = `DOC-sales_invoices-${id}`;
      const lockOn = (day: string) => tx.$executeRaw`
        INSERT INTO period_lock (id, lock_date) VALUES (1, ${day}::date) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;

      await lockOn(DAY);
      const locked = await dryRun(tx);
      expect(classes(locked)[key]).toBe('period-locked negative-total');
      const row = documentRows(locked).get('sales_invoices');
      expect(row).toMatchObject({ action: 'leave', yearClosed: false });
      expect(row?.detail.way_out).toMatch(/lock date moves back/);
      expect(row?.detail.way_out).not.toMatch(/menu|MIGRATION|correct/i);
      await runRepairInTx(script, { mode: 'apply', now: NOW, approved: locked }, tx);
      expect(await validated(tx)).toEqual(OTHERS);

      await lockOn(`${Y}-05-19`);
      expect(classes(await dryRun(tx))[key]).toBe('review negative-total');
    });
  });

  const cancelInvoice = async (tx: Tx, id: string) => callRoute(salesRouter, 'post', '/:id/cancel', {
    ...await createCapUser(tx, ['doc.cancel']), params: { id }, body: { reason: 'total negatif' },
  });

  /** A negative Invoice in the open part of the fixture year; its first quarter is a closed year of its own. */
  async function invoiceAfterClosedQuarter(tx: Tx, w: SalesFlowWorld) {
    const closed = await createFiscalYear(tx, { year: Y, isClosed: true });
    await tx.fiscalYear.update({ where: { id: closed.id }, data: { endDate: new Date(`${Y}-03-31`) } });
    await tx.fiscalYear.update({ where: { id: w.fyId }, data: { startDate: new Date(`${Y}-04-01`) } });
    const id = await negative(tx, w, 'sales_invoices');
    const { invoiceNumber: no } = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
    const lines = [{ accountId: w.accounts.receiptOffset.id, debit: 500_000 }, { accountId: w.accounts.cogs.id, credit: 500_000 }];
    const journal = (entryNumber: string, inClosed: boolean, more: Partial<LegacyJournalInput> = {}) => legacyJournal(
      tx, { fyId: inClosed ? closed.id : w.fyId, userId: w.userId }, { entryNumber, day: inClosed ? `${Y}-02-10` : DAY, lines, ...more },
    );
    /** A COGS queue settled by the journal, of the negative Invoice or of an Invoice of its own. */
    const settledQueue = async (journalId: string, ofInvoice: boolean) => {
      const { queueId } = await legacyCogsQueue(tx, w, {
        partyId: w.customer.id, day: DAY, itemId: w.item.id, revenueAccountId: w.accounts.cogs.id, qty: 10, costAtSale: 0, settled: { journalId, costAtSettle: 50_000 },
      });
      if (ofInvoice) await tx.cogsBackfillQueue.update({ where: { id: queueId }, data: { salesInvoiceId: id } });
    };
    const row = async () => documentRows(await dryRun(tx)).get('sales_invoices');
    return { id, no, closedId: closed.id, journal, settledQueue, row };
  }
  type ClosedQuarter = Awaited<ReturnType<typeof invoiceAfterClosedQuarter>>;

  it.each<[string, (x: ClosedQuarter) => Promise<unknown>]>([
    ['its journal', ({ no, journal }) => journal(`JV-${no}`, true)],
    ['a satellite of its journal', async ({ no, journal }) => { await journal(`JV-${no}`, false); await journal(`JV-${no}-CORR`, true); }],
    ['its COGS journal', async ({ no, journal }) => { await journal(`JV-${no}`, false); await journal(`JV-COGS-${no}`, true); }],
    ['a settlement of its COGS queue', async ({ no, journal, settledQueue }) => settledQueue((await journal(`JV-LAMA-HPP-${no}`, true)).id, true)],
  ])('an Invoice of an open year is `closed-year` when %s is in a closed one, where the menu refuses it too', async (_what, book) => {
    await inWorld(async (tx, w) => {
      const x = await invoiceAfterClosedQuarter(tx, w);
      expect(await x.row()).toMatchObject({ cls: 'review', action: 'cancel-document', detail: { journals: null } });
      await book(x);

      const row = await x.row();
      expect(row).toMatchObject({ cls: 'closed-year', action: 'leave', cause: 'negative-total', yearClosed: true });
      expect(row?.detail.journals).toContain(`(${Y}-02-10)`);
      expect(row?.detail.way_out).toMatch(/journals.*closed fiscal year.*stays NOT VALID/);
      expect(row?.detail.way_out).not.toMatch(/menu|MIGRATION|SQL/);
      await runRepairInTx(script, { mode: 'apply', now: NOW, approved: await dryRun(tx) }, tx);
      expect(await validated(tx)).toEqual(OTHERS);

      expect(await cancelInvoice(tx, x.id)).toMatchObject({ status: 400, body: { code: 'PERIOD_CLOSED' } });
    });
  });

  it('one ledger row stamped with a closed year, or a journal on the lock date, holds the Invoice back as well', async () => {
    await inWorld(async (tx, w) => {
      const { no, closedId, journal, row } = await invoiceAfterClosedQuarter(tx, w);
      const { ledgerIds } = await journal(`JV-${no}`, false, { ledgerFyIds: [undefined, closedId] });
      expect(await row()).toMatchObject({ cls: 'closed-year', action: 'leave', yearClosed: true });

      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${w.fyId} WHERE id = ${ledgerIds[1]}`;
      expect(await row()).toMatchObject({ cls: 'review', detail: { journals: `JV-${no} (${DAY})` } });

      await journal(`JV-${no}-WAPU`, false, { day: `${Y}-04-10` });
      await tx.$executeRaw`
        INSERT INTO period_lock (id, lock_date) VALUES (1, ${`${Y}-04-30`}::date) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      expect(await row()).toMatchObject({ cls: 'period-locked', action: 'leave', yearClosed: false });
    });
  });

  it('journals the cancel leaves alone do not hold an Invoice back: of another number, cancelled, or a settlement shared with another Invoice', async () => {
    await inWorld(async (tx, w) => {
      const { id, no, journal, settledQueue, row } = await invoiceAfterClosedQuarter(tx, w);
      await journal(`JV-${no}`, false);
      await journal(`JV-${no}0`, true);
      await journal(`JV-${no}-CORR`, true, { status: 'Cancelled', ledgerLines: [] });
      const shared = await journal(`JV-LAMA-HPP-${no}`, true);
      await settledQueue(shared.id, true);
      await settledQueue(shared.id, false);

      expect(await row()).toMatchObject({ cls: 'review', action: 'cancel-document', yearClosed: false, detail: { journals: `JV-${no} (${DAY})` } });
      const cancel = await cancelInvoice(tx, id);
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
      expect(classes(await dryRun(tx))).toEqual(allOf('repair not-validated'));
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: shared.id } })).toMatchObject({ status: 'Submitted' });
    });
  });

  it('an Invoice the menu refuses in an open year is not sent to a correction of its total; documents without a journal are', async () => {
    await inWorld(async (tx, w) => {
      const { id, no, journal, row } = await invoiceAfterClosedQuarter(tx, w);
      await journal(`JV-${no}`, false);
      await negative(tx, w, 'sales_orders');
      // A status change of a negative Invoice is refused by its constraint, so Paid is older than it.
      await tx.$executeRawUnsafe('ALTER TABLE sales_invoices DROP CONSTRAINT sales_invoices_grand_total_nonneg_check');
      await tx.salesInvoice.update({ where: { id }, data: { status: 'Paid' } });
      await tx.$executeRawUnsafe(`ALTER TABLE sales_invoices ADD CONSTRAINT sales_invoices_grand_total_nonneg_check
        CHECK (grand_total >= 0 OR status = 'Cancelled') NOT VALID`);

      expect(await cancelInvoice(tx, id)).toMatchObject({ status: 400 });
      const wayOut = (await row())?.detail.way_out;
      expect(wayOut).toMatch(/cancel it from its menu, after its returns, payments.*do not change its total by SQL.*stays NOT VALID until the accountant decides/);
      expect(wayOut).not.toMatch(/MIGRATION|corrects its total/);
      expect(documentRows(await dryRun(tx)).get('sales_orders')?.detail.way_out).toContain('the accountant corrects its total');
    });
  });

  it('a table with a negative document since the dry run is left alone (d), also when it appears after the plan was read again', async () => {
    await inWorld(async (tx, w) => {
      const approved = await dryRun(tx);
      await negative(tx, w, 'quotations');
      let late = false;
      // The document of sales_orders comes in when the plan has passed: only the count inside the batch sees it.
      const slow: RepairScript = {
        ...script,
        step: {
          ...script.step,
          lock: async (t, items) => {
            if (!late && items.some((i) => i.row.key === 'CHECK-sales_orders')) {
              late = true;
              await negative(t, w, 'sales_orders');
            }
            await script.step.lock(t, items);
          },
        },
      };
      const run = await runRepairInTx(slow, { mode: 'apply', now: NOW, approved }, tx);
      expect(statuses(run.matches)).toEqual({ ...allOf('apply'), 'CHECK-quotations': 'changed-since-plan' });
      expect(statuses(run.outcomes)).toEqual({
        'CHECK-proforma_invoices': 'applied', 'CHECK-sales_invoices': 'applied', 'CHECK-sales_orders': 'changed-since-plan',
      });
      expect(await validated(tx)).toEqual(['sales_invoices', 'proforma_invoices']);
    });
  });

  it('each table has a transaction of its own: one that fails leaves the tables before it validated', async () => {
    await inWorld(async (tx) => {
      const failing: RepairScript = {
        ...script,
        step: {
          ...script.step,
          apply: async (t, item, ctx) => {
            await script.step.apply(t, item, ctx);
            if (item.row.key === 'CHECK-sales_orders') throw new Error('stopped by the test');
          },
        },
      };
      const error: unknown = await runRepairInTx(failing, { mode: 'apply', now: NOW, approved: await dryRun(tx), batchSize: 25 }, tx).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RepairBatchError);
      expect(statuses((error as RepairBatchError).outcomes)).toEqual(allOf('applied', TABLES.filter((t) => t !== 'sales_orders')));
      expect(await validated(tx)).toEqual(TABLES.filter((t) => t !== 'sales_orders'));
    });
  });

  it('there is no undo, and the approval cannot be used twice (f)', async () => {
    await inWorld(async (tx) => {
      const approved = await dryRun(tx);
      const { runId } = await runRepairInTx(script, { mode: 'apply', now: NOW, approved }, tx);
      await expect(runRepairInTx(script, { mode: 'undo', now: NOW, runId }, tx)).rejects.toThrow('has no undo');
      await expect(runRepairInTx(script, { mode: 'apply', now: NOW, approved }, tx)).rejects.toThrow('already used by run');
      expect(await validated(tx)).toEqual(TABLES);
    });
  });

  it('a skipped table stays as it is; a decision changed after the dry run is refused (h)', async () => {
    await inWorld(async (tx) => {
      const approved = await dryRun(tx, { 'CHECK-quotations': 'skip' });
      await expect(runRepairInTx(script, { mode: 'apply', now: NOW, approved, decisions: {} }, tx)).rejects.toThrow('the decisions differ from those of the dry run');
      expect(await validated(tx)).toEqual([]);
      await runRepairInTx(script, { mode: 'apply', now: NOW, approved }, tx);
      expect(await validated(tx)).toEqual(TABLES.filter((t) => t !== 'quotations'));
    });
  });

  it('a dropped constraint is reported and the script does not add it', async () => {
    await inWorld(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE quotations DROP CONSTRAINT quotations_grand_total_nonneg_check');
      const found = await dryRun(tx);
      expect(classes(found)).toEqual({ ...allOf('repair not-validated'), 'CHECK-quotations': 'review constraint-missing' });
      await runRepairInTx(script, { mode: 'apply', now: NOW, approved: found }, tx);
      expect(await checkRequiredConstraints()).toMatchObject({
        status: 'error', count: 1, details: [{ table: 'quotations', name: 'quotations_grand_total_nonneg_check', problem: 'missing' }],
      });
    });
  });

  it('left the constraints of this database NOT VALID', async () => {
    const found = await findCheckConstraints(prisma, TABLES);
    expect(SALES_DOC_TOTAL_CONSTRAINTS.map((c) => found.find((f) => f.name === c.name)?.validated)).toEqual([false, false, false, false]);
  });
});
