/**
 * Two old errors of one party that hide each other (plan step 11, 11.L1, 11.L2 and 11.S4 against 11.S1),
 * fixture year 2525. Neither shows a difference while both stand, so each repair waits for a decision. Old data
 * is written with raw SQL inside a rollback transaction and every plan is limited to the fixture. (g) runs
 * after every test.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { aleResyncScript } from '../../scripts/repair/e11-ale-resync';
import { aleStaleVoidScript } from '../../scripts/repair/e11-ale-stale-void';
import { cancelledPiRevisionsScript } from '../../scripts/repair/e11-cancelled-pi-revisions';
import { overpaymentToDepositScript } from '../../scripts/repair/e11-overpayment-to-deposit';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { findApSubledgerDiffs, findArSubledgerDiffs } from '../../services/ledger/arSubledgerCheck';
import { partyBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { readCsv, widenedDifferences, writeEffectiveCsv } from '../../services/repair/repairManifest';
import { findUnfinishedRuns } from '../../services/repair/repairApproval';
import { widenedBy } from '../../services/repair/repairWidening';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { activeRevisionOfCancelledInvoice, insertRow, legacyJournal, overpaidPayment, type LegacyBook } from '../helpers/repairFixture';
import { assertDryRunWritesNothing, runRepairInTx, type Decisions, type DryRunResult } from '../helpers/repairRun';
import { assertReportsAgree, type ReportLine } from '../helpers/reportFixture';
import { bookOf, createSalesFlowWorld, receiveStock, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2525;
const NOW = new Date(`${Y}-09-15T03:00:00Z`);
const JT = 1_000_000;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;
let dir: string;

beforeAll(() => {
  if (!hasDb) return;
  dir = mkdtempSync(path.join(tmpdir(), 'opposite-'));
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface World extends SalesFlowWorld {
  ar: string;
  ap: string;
  sales: string;
  cash: string;
  ppv: string;
  book: LegacyBook;
  receiptMovementId: string;
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
      const base = await createSalesFlowWorld(tx, Y);
      const idOf = async (role: 'AR' | 'AP' | 'SALES' | 'PURCHASE_PRICE_VARIANCE') => (await mappedAccount(tx, role)).id;
      const [ar, ap] = [await idOf('AR'), await idOf('AP')];
      // 11.S1 moves nothing while the receivable or payable holds a balance without a party.
      const { id: nobody } = await tx.party.create({ data: { name: 'IT-OP tanpa pihak', partyType: 'Both' } });
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET party_id = ${nobody} WHERE party_id IS NULL AND account_id = ANY(${[ar, ap]}::text[])`;
      const { movementId } = await receiveStock(tx, base, { warehouseId: base.warehouseA.id, qty: 100, avg: 100_000, day: `${Y}-01-05` });
      await fn(tx, {
        ...base, ar, ap, sales: await idOf('SALES'), ppv: await idOf('PURCHASE_PRICE_VARIANCE'), cash: (await systemAccounts.getCashAccountIds(tx))[0],
        book: { fyId: base.fyId, userId: base.userId }, receiptMovementId: movementId,
      });
      await assertLedgerInvariant(tx, [base.item.id], { warehouses: true });
      await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    vi.useRealTimers();
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

/** Gives its writes back once `fn` is done, to try both orders on one fixture. */
async function trial(tx: Tx, fn: () => Promise<void>): Promise<void> {
  await expect(inSavepoint(tx, async () => { await fn(); throw new RollbackSentinel(); })).rejects.toThrow(RollbackSentinel);
}

type Side = 'CUSTOMER' | 'VENDOR';

/** An invoice of 8 juta and the old payment of 10 that settled it, all of it on the receivable or payable. */
async function overpaid(tx: Tx, w: World, side: Side): Promise<string> {
  const [partyId, control, table] = side === 'CUSTOMER' ? [w.customer.id, w.ar, 'sales_invoices'] : [w.supplier.id, w.ap, 'purchase_invoices'];
  const number = `INV-LAMA-${tag()}`;
  const invoiceId = await insertRow(tx, table, {
    status: 'Paid', updated_at: 'now', invoice_number: number, date: `${Y}-03-01`, party_id: partyId, grand_total: 8 * JT, outstanding: 0, fiscal_year_id: w.fyId, created_by: w.userId,
  });
  await legacyJournal(tx, w.book, { day: `${Y}-03-01`, entryNumber: `JV-${number}`, lines: side === 'CUSTOMER'
    ? [{ accountId: control, debit: 8 * JT, partyId }, { accountId: w.sales, credit: 8 * JT }] : [{ accountId: w.ppv, debit: 8 * JT }, { accountId: control, credit: 8 * JT, partyId }] });
  const { paymentId } = await overpaidPayment(tx, w.book, {
    type: side === 'CUSTOMER' ? 'Receive' : 'Pay', partyId, accountId: w.cash, controlAccountId: control, day: `${Y}-03-05`, amount: 10 * JT, allocated: { invoiceId, amount: 8 * JT },
  });
  return `PAY-${paymentId}`;
}

const saleLines = (w: World, amount: number): ReportLine[] => [{ accountId: w.ar, debit: amount, partyId: w.customer.id }, { accountId: w.sales, credit: amount }];

/** An invoice of 2 juta with its journal: `Cancelled` leaves the ledger rows active, `Submitted` has none. */
async function wrongSale(tx: Tx, w: World, status: 'Cancelled' | 'Submitted', amount = 2 * JT): Promise<string> {
  const number = `INV-LAMA-${tag()}`;
  await insertRow(tx, 'sales_invoices', {
    status, updated_at: 'now', invoice_number: number, date: `${Y}-04-01`, party_id: w.customer.id, grand_total: amount, outstanding: status === 'Cancelled' ? 0 : amount, fiscal_year_id: w.fyId, created_by: w.userId,
  });
  const { id } = await legacyJournal(tx, w.book, {
    day: `${Y}-04-01`, status, entryNumber: `JV-${number}`, lines: saleLines(w, amount), ...(status === 'Submitted' ? { ledgerLines: [] } : {}),
  });
  return id;
}

/** The price of a cancelled purchase invoice raised by `amount`, its journal still in force. */
async function wrongRevision(tx: Tx, w: World, amount: number): Promise<string> {
  const { journalId } = await activeRevisionOfCancelledInvoice(tx, w.book, {
    partyId: w.supplier.id, day: `${Y}-04-01`, total: 10 * JT, delta: amount, inventoryAccountId: w.accounts.inventory.id, payableAccountId: w.ap,
    items: [{ itemId: w.item.id, receiptMovementId: w.receiptMovementId, delta: amount }],
  });
  return journalId;
}

const voids = (...journalIds: string[]) => aleStaleVoidScript({ scope: { journalIds }, clock: () => NOW });
const resyncs = (...journalIds: string[]) => aleResyncScript({ scope: { journalIds }, clock: () => NOW });
const revisions = (...journalIds: string[]) => cancelledPiRevisionsScript({ journalIds });
const deposits = (w: World) => overpaymentToDepositScript({ partyIds: [w.customer.id, w.supplier.id] });

const plan = (tx: Tx, script: RepairScript, decisions: Decisions = {}) => runRepairInTx(script, { mode: 'dry-run', now: NOW, decisions }, tx);
async function run(tx: Tx, script: RepairScript, decisions: Decisions = {}, batchSize?: number) {
  const approved = await plan(tx, script, decisions);
  return { approved, ...(await runRepairInTx(script, { mode: 'apply', now: NOW, approved, batchSize }, tx)) };
}
const undo = (tx: Tx, script: RepairScript, runId: string) => runRepairInTx(script, { mode: 'undo', now: NOW, runId }, tx);

const rowOf = ({ plan: { rows } }: DryRunResult, key: string) => rows.find((r) => r.key === key)!;
const verdict = async (tx: Tx, script: RepairScript, key: string) => {
  const row = rowOf(await plan(tx, script), key);
  return row ? `${row.cls} ${row.cause} ${(row.choices ?? []).join('|')}` : 'no row';
};
const widened = ({ effective }: DryRunResult) => widenedDifferences(effective).map((i) => `${i.role} ${i.before.toFixed(2)} -> ${i.after.toFixed(2)} by ${i.keys.join(' ')}`);
/** Ledger minus subledger of the party. */
const difference = async (tx: Tx, w: World, side: Side) => {
  const [found] = side === 'CUSTOMER' ? await findArSubledgerDiffs(tx, { partyIds: [w.customer.id] }) : await findApSubledgerDiffs(tx, { partyIds: [w.supplier.id] });
  return found?.difference.toFixed(2) ?? '0.00';
};
const balance = async (tx: Tx, accountId: string, partyId: string) => (await partyBalancesAsOf(tx, `${Y}-12-31`, [accountId])).get(partyId)?.toFixed(2) ?? '0.00';
const revenue = async (tx: Tx, w: World) => {
  const { _sum } = await tx.accountingLedgerEntry.aggregate({ where: { accountId: w.sales, isCancelled: false, fiscalYearId: w.fyId }, _sum: { debit: true, credit: true } });
  return Number(_sum.credit) - Number(_sum.debit);
};
/** The books of the Customer once both errors are gone: nothing owed, 2 juta of deposit, 8 juta sold. */
const assertCustomerRight = async (tx: Tx, w: World) => {
  const deposit = (await mappedAccount(tx, 'CUSTOMER_DEPOSIT')).id;
  expect([await difference(tx, w, 'CUSTOMER'), await balance(tx, w.ar, w.customer.id), Math.abs(Number(await balance(tx, deposit, w.customer.id))), await revenue(tx, w)]).toEqual(['0.00', '0.00', 2 * JT, 8 * JT]);
  await assertArApClean(tx, [w.customer.id]);
  await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customer.id] });
};

d('opposite old errors of one party', () => {
  it('11.L1 against 11.S1: each row names the other one and what the choices leave; blank decisions change nothing', () => inWorld(async (tx, w) => {
    const [payment, stale] = [await overpaid(tx, w, 'CUSTOMER'), await wrongSale(tx, w, 'Cancelled')];
    const key = `JE-${stale}`;
    expect(await difference(tx, w, 'CUSTOMER')).toBe('0.00');
    const first = await assertDryRunWritesNothing(voids(stale), { now: NOW }, tx);
    expect(first.manifest.approvalHash).toBeNull();
    expect(rowOf(first, key)).toMatchObject({ cls: 'review', cause: 'impact-worse', choices: ['skip', 'apply'] });
    const { name } = await tx.party.findUniqueOrThrow({ where: { id: w.customer.id } });
    expect(rowOf(first, key).detail).toMatchObject({
      opposite_rows: expect.stringMatching(new RegExp(`^e11-overpayment-to-deposit ${payment} \\(PAY-LAMA-\\S+\\) AR \\+2000000\\.00$`)),
      if_skip: `AR ${name} stays 0.00`,
      if_apply: `AR ${name} 0.00 -> -2000000.00, then 0.00 with ${payment} of e11-overpayment-to-deposit repaired as well`,
    });
    const hidden = rowOf(await assertDryRunWritesNothing(deposits(w), { now: NOW }, tx), payment);
    expect([hidden.cls, hidden.cause, hidden.choices]).toEqual(['review', 'no-party-credit', undefined]);
    expect(hidden.detail.opposite_rows).toMatch(new RegExp(`^e11-ale-stale-void ${key} \\(JV-INV-LAMA-\\S+\\) AR -2000000\\.00$`));

    const blank = await run(tx, voids(stale));
    expect([blank.outcomes, blank.matches.map((m) => `${m.decision} ${m.status}`), widened(blank.approved)]).toEqual([[], ['skip skipped-by-decision'], []]);
    expect((await run(tx, deposits(w))).outcomes).toEqual([]);
    expect([await difference(tx, w, 'CUSTOMER'), await balance(tx, w.ar, w.customer.id), await revenue(tx, w)]).toEqual(['0.00', '0.00', 10 * JT]);
  }), 180_000);

  it('11.L1 against 11.S1: the void first or the deposit run first, the books end right and both runs can be undone', () => inWorld(async (tx, w) => {
    const [payment, stale] = [await overpaid(tx, w, 'CUSTOMER'), await wrongSale(tx, w, 'Cancelled')];
    const key = `JE-${stale}`;
    for (const depositsFirst of [false, true]) await trial(tx, async () => {
      if (depositsFirst) expect((await run(tx, deposits(w))).outcomes).toEqual([]);
      const taken = await run(tx, voids(stale), { [key]: 'apply' });
      expect(taken.outcomes).toEqual([{ key, status: 'applied' }]);
      expect(await difference(tx, w, 'CUSTOMER')).toBe('-2000000.00');
      expect(await verdict(tx, voids(stale), key)).toBe('no row');
      const moved = await run(tx, deposits(w));
      expect(moved.outcomes).toEqual([{ key: payment, status: 'applied' }]);
      await assertCustomerRight(tx, w);
      expect([(await run(tx, voids(stale))).outcomes, (await run(tx, deposits(w))).outcomes]).toEqual([[], []]);

      await undo(tx, deposits(w), moved.runId);
      expect(await difference(tx, w, 'CUSTOMER')).toBe('-2000000.00');
      await undo(tx, voids(stale), taken.runId);
      expect([await difference(tx, w, 'CUSTOMER'), await revenue(tx, w)]).toEqual(['0.00', 10 * JT]);
      expect(await verdict(tx, voids(stale), key)).toBe('review impact-worse skip|apply');
    });
  }), 180_000);

  it('taking only one of the two is reported, in the row, in the effective file and by the difference left', () => inWorld(async (tx, w) => {
    const [, stale] = [await overpaid(tx, w, 'CUSTOMER'), await wrongSale(tx, w, 'Cancelled')];
    const key = `JE-${stale}`;
    const decided = await plan(tx, voids(stale), { [key]: 'apply' });
    expect(widened(decided)).toEqual([`AR 0.00 -> -2000000.00 by ${key}`]);
    const file = path.join(dir, 'satu.effective.csv');
    writeEffectiveCsv(file, decided.effective);
    expect(readCsv(readFileSync(file, 'utf8')).filter((r) => r.section === 'widened')).toMatchObject([{ key, account_name: 'AR', before: '0.00', after: '-2000000.00' }]);
    await runRepairInTx(voids(stale), { mode: 'apply', now: NOW, approved: decided }, tx);
    expect(await difference(tx, w, 'CUSTOMER')).toBe('-2000000.00');
    // The other row is no longer hidden: it is a repair on its own now.
    expect((await plan(tx, deposits(w))).plan.rows.map((r) => `${r.cls} ${r.cause}`)).toEqual(['repair overpaid']);
  }), 180_000);

  it('the approval is one of the difference it showed: another difference of the party since voids it', () => inWorld(async (tx, w) => {
    const [, stale] = [await overpaid(tx, w, 'CUSTOMER'), await wrongSale(tx, w, 'Cancelled')];
    const key = `JE-${stale}`;
    const approved = await plan(tx, voids(stale), { [key]: 'apply' });
    await expect(runRepairInTx(voids(stale), { mode: 'apply', now: NOW, approved, decisions: {} }, tx)).rejects.toThrow('the decisions differ');
    await legacyJournal(tx, w.book, { day: `${Y}-05-01`, lines: [{ accountId: w.sales, debit: JT }, { accountId: w.ar, credit: JT, partyId: w.customer.id }] });
    const late = await runRepairInTx(voids(stale), { mode: 'apply', now: NOW, approved }, tx);
    expect([late.outcomes, late.matches.map((m) => m.status)]).toEqual([[], ['changed-since-plan']]);
    // With the opposite error gone the row is an ordinary repair, which the approval of the other state does not cover.
    await legacyJournal(tx, w.book, { day: `${Y}-05-01`, lines: saleLines(w, 5 * JT) });
    expect(await verdict(tx, voids(stale), key)).toBe('repair cancelled-active-ale ');
    expect((await runRepairInTx(voids(stale), { mode: 'apply', now: NOW, approved: { ...approved, manifest: { ...approved.manifest } } }, tx).catch((e: Error) => e.message))).toContain('already used by run');
  }), 180_000);

  it.each(['void first', 'resync first'])('11.L1 against 11.L2, %s: the second one is an ordinary repair then', (order) => inWorld(async (tx, w) => {
    const [stale, missing] = [await wrongSale(tx, w, 'Cancelled'), await wrongSale(tx, w, 'Submitted')];
    const all = [{ script: voids(stale), key: `JE-${stale}` }, { script: resyncs(missing), key: `JE-${missing}` }];
    const [one, other] = order === 'void first' ? all : [...all].reverse();
    for (const { script, key } of all) expect(await verdict(tx, script, key)).toBe('review impact-worse skip|apply');
    expect(rowOf(await plan(tx, one.script), one.key).detail.opposite_rows).toContain(`${other.script.name} ${other.key}`);
    expect((await run(tx, one.script)).outcomes).toEqual([]);
    expect((await run(tx, one.script, { [one.key]: 'apply' })).outcomes).toEqual([{ key: one.key, status: 'applied' }]);
    expect(await verdict(tx, other.script, other.key)).toMatch(/^repair (cancelled-active-ale|no-ledger) $/);
    expect((await run(tx, other.script)).outcomes).toEqual([{ key: other.key, status: 'applied' }]);
    expect([await difference(tx, w, 'CUSTOMER'), await balance(tx, w.ar, w.customer.id), await revenue(tx, w)]).toEqual(['0.00', '2000000.00', 2 * JT]);
    await assertArApClean(tx, [w.customer.id]);
  }), 180_000);

  it.each([1, 25])('two rows of one script that hide each other go in one run, in batches of %d', (batchSize) => inWorld(async (tx, w) => {
    const stale = await wrongSale(tx, w, 'Cancelled');
    const { id: back } = await legacyJournal(tx, w.book, {
      day: `${Y}-04-02`, status: 'Cancelled', lines: [{ accountId: w.accounts.receiptOffset.id, debit: 2 * JT }, { accountId: w.ar, credit: 2 * JT, partyId: w.customer.id }],
    });
    await tx.$executeRaw`UPDATE journal_entries SET source_type = 'MANUAL' WHERE id = ${back}`;
    const script = voids(stale, back);
    const keys = [`JE-${stale}`, `JE-${back}`];
    expect(await Promise.all(keys.map((k) => verdict(tx, script, k)))).toEqual(['review impact-worse skip|apply', 'review impact-worse skip|apply']);
    const both = await run(tx, script, { [keys[0]]: 'apply', [keys[1]]: 'apply' }, batchSize);
    expect([both.outcomes.map((o) => o.status), widened(both.approved)]).toEqual([['applied', 'applied'], []]);
    await assertArApClean(tx, [w.customer.id]);
    await undo(tx, script, both.runId);
    expect(await verdict(tx, script, keys[0])).toBe('review impact-worse skip|apply');
  }), 180_000);

  /** The script, but its process dies when it comes to `key`. */
  const dyingAt = (script: RepairScript, key: string): RepairScript => ({ ...script, step: { ...script.step, apply: async (tx, item, ctx) => {
    if (item.row.key === key) throw new Error('proses mati');
    return script.step.apply(tx, item, ctx);
  } } });

  /** A Submitted invoice of 2 juta whose ledger rows hold 4: the resync takes 2 juta off the receivable. */
  async function doubledSale(tx: Tx, w: World): Promise<string> {
    const number = `INV-LAMA-${tag()}`;
    await insertRow(tx, 'sales_invoices', {
      status: 'Submitted', updated_at: 'now', invoice_number: number, date: `${Y}-04-01`, party_id: w.customer.id, grand_total: 2 * JT, outstanding: 2 * JT, fiscal_year_id: w.fyId, created_by: w.userId,
    });
    return (await legacyJournal(tx, w.book, { day: `${Y}-04-01`, entryNumber: `JV-${number}`, lines: saleLines(w, 2 * JT), ledgerLines: saleLines(w, 4 * JT) })).id;
  }

  /** Two rows of one script that hide each other, both decided. */
  const PAIRS: [string, Side, (tx: Tx, w: World) => Promise<{ script: RepairScript; decided: Record<string, string> }>][] = [
    ['11.L1', 'CUSTOMER', async (tx, w) => {
      const stale = await wrongSale(tx, w, 'Cancelled');
      const { id: back } = await legacyJournal(tx, w.book, {
        day: `${Y}-04-02`, status: 'Cancelled', lines: [{ accountId: w.accounts.receiptOffset.id, debit: 2 * JT }, { accountId: w.ar, credit: 2 * JT, partyId: w.customer.id }],
      });
      await tx.$executeRaw`UPDATE journal_entries SET source_type = 'MANUAL' WHERE id = ${back}`;
      return { script: voids(stale, back), decided: { [`JE-${stale}`]: 'apply', [`JE-${back}`]: 'apply' } };
    }],
    ['11.L2', 'CUSTOMER', async (tx, w) => {
      const ids = [await wrongSale(tx, w, 'Submitted'), await doubledSale(tx, w)];
      return { script: resyncs(...ids), decided: Object.fromEntries(ids.map((id) => [`JE-${id}`, 'apply'])) };
    }],
    ['11.S4', 'VENDOR', async (tx, w) => {
      const ids = [await wrongRevision(tx, w, 2 * JT), await wrongRevision(tx, w, -2 * JT)];
      return { script: revisions(...ids), decided: Object.fromEntries(ids.map((id) => [`JV-${id}`, 'void-only'])) };
    }],
  ];

  it.each(PAIRS)('%s: a run that died between two opposite rows is finished by --resume', (_name, side, build) => inWorld(async (tx, w) => {
    const { script, decided } = await build(tx, w);
    const [first, second] = Object.keys(decided).sort();
    expect(await difference(tx, w, side)).toBe('0.00');
    const approved = await plan(tx, script, decided);
    expect(approved.matches.map((m) => m.status)).toEqual(['apply', 'apply']);
    expect(widened(approved).filter((l) => /^A[RP] /.test(l))).toEqual([]);
    await expect(runRepairInTx(dyingAt(script, second), { mode: 'apply', now: NOW, approved, batchSize: 1, crash: true }, tx)).rejects.toThrow('proses mati');
    expect(await difference(tx, w, side)).toMatch(/^-?2000000\.00$/);
    const [resumeRunId] = await findUnfinishedRuns(tx, script.name);
    const resumed = await runRepairInTx(script, { mode: 'apply', now: NOW, approved, resumeRunId }, tx);
    expect(resumed.matches.map((m) => [m.key, m.status])).toEqual([[first, 'applied-before'], [second, 'apply']]);
    expect(resumed.outcomes).toEqual([{ key: second, status: 'applied' }]);
    expect(await difference(tx, w, side)).toBe('0.00');
    expect((await plan(tx, script)).plan.rows).toEqual([]);
  }), 180_000);

  it.each(PAIRS)('%s: another change of the difference since the interruption voids the approval of the row left', (_name, side, build) => inWorld(async (tx, w) => {
    const { script, decided } = await build(tx, w);
    const [first, second] = Object.keys(decided).sort();
    const approved = await plan(tx, script, decided);
    await expect(runRepairInTx(dyingAt(script, second), { mode: 'apply', now: NOW, approved, batchSize: 1, crash: true }, tx)).rejects.toThrow('proses mati');
    const [partyId, control] = side === 'CUSTOMER' ? [w.customer.id, w.ar] : [w.supplier.id, w.ap];
    await legacyJournal(tx, w.book, { day: `${Y}-05-01`, lines: [{ accountId: control, debit: JT, partyId }, { accountId: w.sales, credit: JT }] });
    const [resumeRunId] = await findUnfinishedRuns(tx, script.name);
    const resumed = await runRepairInTx(script, { mode: 'apply', now: NOW, approved, resumeRunId }, tx);
    expect(resumed.matches.map((m) => [m.key, m.status])).toEqual([[first, 'applied-before'], [second, 'changed-since-plan']]);
    expect(resumed.outcomes).toEqual([]);
    expect(widenedBy(approved.manifest.widening.effects, new Set([first])).filter((i) => i.scope === 'party')).toMatchObject([{ keys: [first], unwritten: [second] }]);
  }), 180_000);

  it('a closed year: neither row tells to do what no script can; once the year is open again both are repaired', () => inWorld(async (tx, w) => {
    const [payment, stale] = [await overpaid(tx, w, 'CUSTOMER'), await wrongSale(tx, w, 'Cancelled')];
    const key = `JE-${stale}`;
    const setClosed = (isClosed: boolean) => tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed } });
    await setClosed(true);
    const closed = rowOf(await plan(tx, voids(stale)), key);
    expect([closed.cls, closed.cause, closed.choices, closed.correction, closed.detail.if_apply]).toEqual(['closed-year', 'impact-worse', undefined, undefined, undefined]);
    expect(closed.detail.note).toMatch(/no script writes in a closed year.*reopen that year/);
    expect(closed.detail.note).not.toContain('if_apply');
    const hidden = rowOf(await plan(tx, deposits(w)), payment).detail;
    expect(hidden.opposite_rows).toContain(key);
    expect(hidden.note).toMatch(/cannot repair it now: no script writes in a closed year.*reopen that year/);
    expect(hidden.note).not.toContain('repair that one first');
    await setClosed(false);
    expect((await run(tx, voids(stale), { [key]: 'apply' })).outcomes).toEqual([{ key, status: 'applied' }]);
    expect((await run(tx, deposits(w))).outcomes).toEqual([{ key: payment, status: 'applied' }]);
    await assertCustomerRight(tx, w);
  }), 180_000);

  it('a locked period: both rows say to move the lock date first, and then the decision is there', () => inWorld(async (tx, w) => {
    const [payment, stale] = [await overpaid(tx, w, 'CUSTOMER'), await wrongSale(tx, w, 'Cancelled')];
    const key = `JE-${stale}`;
    await tx.$executeRaw`INSERT INTO period_lock (id, lock_date) VALUES (1, ${`${Y}-04-30`}::date) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
    const locked = rowOf(await plan(tx, voids(stale)), key);
    expect([locked.cls, locked.choices]).toEqual(['period-locked', undefined]);
    expect(locked.detail.note).toContain('move it back first');
    expect(rowOf(await plan(tx, deposits(w)), payment).detail.note).toMatch(/cannot repair it now: .*move it back first/);
    await tx.$executeRaw`UPDATE period_lock SET lock_date = NULL WHERE id = 1`;
    expect(await verdict(tx, voids(stale), key)).toBe('review impact-worse skip|apply');
  }), 180_000);

  it('11.S4 against 11.S1: the row says that a void is final; either order ends with a clear payable and the right stock', () => inWorld(async (tx, w) => {
    const [payment, journalId] = [await overpaid(tx, w, 'VENDOR'), await wrongRevision(tx, w, 2 * JT)];
    const key = `JV-${journalId}`;
    const script = revisions(journalId);
    const gap = async () => (await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] })).accounts[0].difference.toFixed(2);
    expect(await difference(tx, w, 'VENDOR')).toBe('0.00');
    const row = rowOf(await assertDryRunWritesNothing(script, { now: NOW }, tx), key);
    expect([row.cls, row.cause, row.choices]).toEqual(['irreversible', 'party-worse', ['skip', 'void-split', 'void-only']]);
    expect(row.detail).toMatchObject({
      undo: expect.stringContaining('a void cannot be undone'), opposite_rows: expect.stringContaining(`e11-overpayment-to-deposit ${payment}`),
      if_skip: expect.stringMatching(/^AP .* stays 0\.00$/), if_apply: expect.stringMatching(/^AP .* 0\.00 -> -2000000\.00, then 0\.00 with PAY-/),
    });
    expect(rowOf(await plan(tx, deposits(w)), payment).detail.opposite_rows).toContain(`e11-cancelled-pi-revisions ${key}`);

    const before = await bookOf(tx, w.item.id);
    expect((await run(tx, script)).outcomes).toEqual([]);
    expect([await difference(tx, w, 'VENDOR'), await bookOf(tx, w.item.id), await gap()]).toEqual(['0.00', before, '0.00']);

    for (const depositsFirst of [false, true]) await trial(tx, async () => {
      if (depositsFirst) expect((await run(tx, deposits(w))).outcomes).toEqual([]);
      const voided = await run(tx, script, { [key]: 'void-split' });
      expect([voided.outcomes, widened(voided.approved)]).toEqual([[{ key, status: 'applied' }], [`AP 0.00 -> -2000000.00 by ${key}`]]);
      await expect(undo(tx, script, voided.runId)).rejects.toThrow('irreversible');
      expect((await run(tx, deposits(w))).outcomes).toEqual([{ key: payment, status: 'applied' }]);
      expect([await difference(tx, w, 'VENDOR'), await balance(tx, w.ap, w.supplier.id), await gap(), (await bookOf(tx, w.item.id)).value]).toEqual(['0.00', '0.00', '0.00', '10000000.00']);
      await assertArApClean(tx, [w.supplier.id]);
      expect((await run(tx, script)).outcomes).toEqual([]);
    });
  }), 180_000);

  it('an opposite error these scripts do not know is not guessed', () => inWorld(async (tx, w) => {
    const stale = await wrongSale(tx, w, 'Cancelled');
    await legacyJournal(tx, w.book, { day: `${Y}-05-01`, lines: [{ accountId: w.sales, debit: 2 * JT }, { accountId: w.ar, credit: 2 * JT, partyId: w.customer.id }] });
    const { detail } = rowOf(await plan(tx, voids(stale)), `JE-${stale}`);
    expect([detail.opposite_rows, detail.if_apply]).toEqual([expect.stringMatching(/^none found/), expect.stringMatching(/0\.00 -> -2000000\.00$/)]);
  }), 180_000);
});
