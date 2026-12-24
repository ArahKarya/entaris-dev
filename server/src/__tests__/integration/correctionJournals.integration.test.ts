/**
 * Correction journals from a corrections.csv (plan step 11, PR-11.G1), fixture year 2507; the closed year is
 * 2530 (reserve of plan §6.3). Old data is written with raw SQL inside a rollback transaction and the plan
 * holds only the keys of the test's file. Letters are those of plan §1 rule 9. assertLedgerInvariant does not
 * apply: the script refuses every inventory account.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Prisma, PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { correctionJournalsScript } from '../../scripts/repair/e11-correction-journals';
import type { RepairScript } from '../../scripts/repair/lib/repairCli';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { findArSubledgerDiffs } from '../../services/ledger/arSubledgerCheck';
import { manualPartyAdjustments } from '../../services/ledger/partyAdjustments';
import { correctionJournalsUndo } from '../../services/repair/correctionJournals';
import type { RepairItemRecord } from '../../services/repair/repairAudit';
import { CORRECTION_COLUMNS, correctionRows, writeCorrectionsCsv } from '../../services/repair/repairCorrections';
import { loadRepairDecisions } from '../../services/repair/repairDecisions';
import { rowFingerprint, type RepairPlanRow } from '../../services/repair/repairPlan';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertRegistersMatchGl, createRegisterWorld, depositGuarantee, mapRegisterRole, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';
import { closeFixtureYear, insertRow, legacyJournal, type LegacyBook } from '../helpers/repairFixture';
import {
  assertClosedYearUntouched, assertDryRunWritesNothing, assertImpactNotWorse, assertRepairIdempotent, assertUndoRestores, runRepairInTx, type Decisions, type DryRunResult,
} from '../helpers/repairRun';
import { assertReportsAgree, leaf, postReportJournal } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2507;
const CLOSED = 2530;
const NOW = new Date(`${Y}-06-15T03:00:00Z`);
const day = (md: string) => `${Y}-${md}`;
const money = (v: number) => new Prisma.Decimal(v);
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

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

interface World extends RegisterWorld {
  book: LegacyBook;
  closed: FiscalYear;
  closedBook: LegacyBook;
  /** Account number and fiscal year name as the file writes them. */
  number: Record<'receivable' | 'payable' | 'revenue' | 'expense' | 'capital' | 'cash' | 'guarantee' | 'retained', string>;
  yearName: string;
}

/** The register world with AR and AP on its own leaves, and the year 2530 for the tests to close. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      const { accounts, userId } = base;
      await mapRegisterRole(tx, 'AR', accounts.receivable.id);
      await mapRegisterRole(tx, 'AP', accounts.payable.id);
      const closed = await createFiscalYear(tx, { year: CLOSED });
      const { receivable, payable, revenue, expense, capital, cash } = accounts;
      const named = { receivable, payable, revenue, expense, capital, cash, guarantee: base.registers.guarantee, retained: await mappedAccount(tx, 'RETAINED_EARNINGS') };
      const rows = await tx.account.findMany({ where: { id: { in: Object.values(named).map((a) => a.id) } } });
      const number = Object.fromEntries(Object.entries(named).map(([name, { id }]) => [name, rows.find((a) => a.id === id)!.accountNumber])) as World['number'];
      const { name: yearName } = await tx.fiscalYear.findUniqueOrThrow({ where: { id: base.fy.id } });
      await fn(tx, { ...base, closed, number, yearName, book: { fyId: base.fy.id, userId }, closedBook: { fyId: closed.id, userId } });
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    systemAccounts.invalidateCache();
  }
}

const numberOf = async (tx: Tx, id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).accountNumber;

type Cells = Partial<Record<(typeof CORRECTION_COLUMNS)[number], string>>;
/** The lines of one key: [account number, amount (credit when negative), other cells]. */
const group = (key: string, lines: [string, number, Cells?][], over: Cells = {}): Cells[] => lines.map(([account_number, amount, cells]) => ({
  key, kind: 'doc', status: 'proposed', origin_closed: 'no', finding: 'uji tangan', account_number, ...(amount < 0 ? { credit: String(-amount) } : { debit: String(amount) }), ...over, ...cells,
}));
const csv = (...groups: Cells[][]): string =>
  [CORRECTION_COLUMNS.join(','), ...groups.flat().map((r) => CORRECTION_COLUMNS.map((c) => r[c] ?? '').join(','))].join('\n');

const FILE = 'koreksi.csv';
const script = (text: string) => correctionJournalsScript(() => text);
const input = (over: { phase?: string; decisions?: Decisions } = {}) =>
  ({ now: NOW, options: { plan: FILE, ...(over.phase ? { phase: over.phase } : {}) }, decisions: over.decisions });
const dryRun = (tx: Tx, text: string, over: Parameters<typeof input>[0] = {}) => runRepairInTx(script(text), { mode: 'dry-run', ...input(over) }, tx);
const apply = (tx: Tx, text: string, approved: DryRunResult) => runRepairInTx(script(text), { mode: 'apply', now: NOW, approved }, tx);
const run = async (tx: Tx, text: string) => apply(tx, text, await dryRun(tx, text));
const verdict = (r: RepairPlanRow) => `${r.cls} ${r.cause}`;
const verdicts = async (tx: Tx, text: string, over: Parameters<typeof input>[0] = {}) => (await dryRun(tx, text, over)).plan.rows.map(verdict);
const statuses = (matches: readonly { key: string; status: string }[]) => Object.fromEntries(matches.map((m) => [m.key, m.status]));
const impacts = (row: RepairPlanRow) => (row.impact ?? []).map((i) => `${i.role} ${i.before.toFixed(2)} -> ${i.after.toFixed(2)}`);

const balance = async (tx: Tx, id: string) => (await tx.account.findUniqueOrThrow({ where: { id } })).balance.toFixed(2);
const journalOf = (tx: Tx, key: string) =>
  tx.journalEntry.findFirst({ where: { sourceKey: `REPAIR:e11-correction-journals:correction:${key}`, status: 'Submitted' }, include: { items: true } });
const repairJournals = (tx: Tx) => tx.journalEntry.count({ where: { sourceKey: { startsWith: 'REPAIR:' } } });
/** Receivable of the Customer and of the rows without a party: ledger minus subledger. */
async function arDiffs(tx: Tx, w: World): Promise<{ customer: string; none: string }> {
  const rows = await findArSubledgerDiffs(tx);
  const of = (id: string | null) => rows.filter((r) => r.partyId === id).reduce((sum, r) => sum + Number(r.difference), 0).toFixed(2);
  return { customer: of(w.customer.id), none: of(null) };
}

/** An imported receivable nobody was named on. */
const importWithoutParty = (tx: Tx, w: World, amount = 100) =>
  legacyJournal(tx, w.book, { day: day('02-10'), lines: [{ accountId: w.accounts.receivable.id, debit: amount }, { accountId: w.accounts.capital.id, credit: amount }] });
const namesParty = (w: World, key: string, amount = 100, over: Cells = {}) =>
  group(key, [[w.number.receivable, -amount, { from: 'yes' }], [w.number.receivable, amount, { party_code: w.customer.id }]], { kind: 'party-adjust', ...over });

/** An old invoice; with `accountId` its line is booked to that account. */
async function invoice(tx: Tx, w: World, amount: number, accountId?: string): Promise<{ id: string; number: string }> {
  const number = `SI-LAMA-${tag()}`;
  const id = await insertRow(tx, 'sales_invoices', {
    status: 'Submitted', updated_at: 'now', invoice_number: number, date: day('02-01'), party_id: w.customer.id, grand_total: amount, outstanding: amount,
    fiscal_year_id: w.book.fyId, created_by: w.book.userId,
  });
  if (accountId) {
    await insertRow(tx, 'sales_invoice_items', { sales_invoice_id: id, item_name: 'Jasa uji', quantity: 1, unit: 'x', rate: amount, amount, account_id: accountId });
  }
  return { id, number };
}

/** A receivable of the Customer in the ledger only: an invoice cancelled in the closed year whose journal stayed. */
const staleSale = (tx: Tx, w: World, amount: number, ledgerFyIds?: (string | undefined)[], book = w.closedBook) => legacyJournal(tx, book, {
  day: book === w.closedBook ? `${CLOSED}-02-01` : day('02-01'), status: 'Cancelled', ledgerFyIds,
  lines: [{ accountId: w.accounts.receivable.id, debit: amount, partyId: w.customer.id }, { accountId: w.accounts.revenue.id, credit: amount }],
});

/** The file 11.L1 writes for such a journal, through the shared writer. */
async function staleVoidProposal(tx: Tx, w: World, journalIds: string[], amount: number, incomes = [w.number.revenue]): Promise<string> {
  const zero = { debit: 0, credit: 0 };
  const line = (accountNumber: string, over: Partial<typeof zero>, partyCode: string | null) => {
    const { debit, credit } = { ...zero, ...over };
    return { kind: 'doc' as const, accountNumber, debit: money(debit), credit: money(credit), partyCode, memo: 'Membalik jurnal lama' };
  };
  const rows = journalIds.map((id): RepairPlanRow => ({
    key: `JE-${id}`, cls: 'closed-year', action: 'void-ale', cause: 'cancelled-active-ale', fingerprint: rowFingerprint('closed-year', 'void-ale', id),
    fiscalYear: w.closed.name, yearClosed: true, originFiscalYear: w.closed.name, originClosed: true, amount: money(amount), detail: {},
    correction: [line(w.number.receivable, { credit: amount }, w.customer.id), ...incomes.map((income) => line(income, { debit: amount / incomes.length }, null))],
  }));
  const dir = mkdtempSync(path.join(tmpdir(), 'koreksi-uji-'));
  try {
    writeCorrectionsCsv(path.join(dir, FILE), await correctionRows(tx, 'e11-ale-stale-void', rows));
    return readFileSync(path.join(dir, FILE), 'utf8');
  } finally {
    rmSync(dir, { recursive: true });
  }
}

d('e11-correction-journals', () => {
  it('(a) (b) (g) moves an invoice booked to a wrong account to revenue, and every report agrees', async () => {
    await inWorld(async (tx, w) => {
      const { number } = await invoice(tx, w, 100, w.accounts.expense.id);
      await legacyJournal(tx, w.book, { day: day('02-01'), lines: [{ accountId: w.accounts.receivable.id, debit: 100, partyId: w.customer.id }, { accountId: w.accounts.expense.id, credit: 100 }] });
      const text = csv(group('SI-1', [[w.number.expense, 100], [w.number.revenue, -100]], { finding: `8.0a:sales-accounts:${number}`, origin_fy: w.yearName }));
      const [expense, revenue] = [await balance(tx, w.accounts.expense.id), await balance(tx, w.accounts.revenue.id)];

      const approved = await assertDryRunWritesNothing(script(text), input(), tx);
      const [row] = approved.plan.rows;
      expect([verdict(row), row.detail.finding_state, row.amount?.toFixed(2), row.impact]).toEqual(['repair doc', 'open', '100.00', []]);
      expect(approved.effective[0].lines.map((l) => [l.accountNumber, l.debit.toFixed(2), l.credit.toFixed(2), l.fiscalYear])).toEqual([
        [w.number.expense, '100.00', '0.00', w.yearName], [w.number.revenue, '0.00', '100.00', w.yearName],
      ]);
      const { outcomes } = await apply(tx, text, approved);
      expect(outcomes).toEqual([{ key: 'SI-1', status: 'applied' }]);
      const journal = await journalOf(tx, 'SI-1');
      expect(journal).toMatchObject({ sourceType: 'SYSTEM_DOC', date: new Date(`${day('06-15')}T00:00:00.000Z`), narration: `Perbaikan data lama (e11-correction-journals): koreksi SI-1, temuan 8.0a:sales-accounts:${number}` });
      expect(Number(await balance(tx, w.accounts.expense.id)) - Number(expense)).toBe(100);
      expect(Number(await balance(tx, w.accounts.revenue.id)) - Number(revenue)).toBe(100);
      await assertArApClean(tx, [w.customer.id]);
      await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties: [w.customer.id] });
    });
  });

  it('(b) (g) names the party of an imported receivable: both the rows without a party and the Customer end without a difference', async () => {
    await inWorld(async (tx, w) => {
      const before = await arDiffs(tx, w);
      await importWithoutParty(tx, w);
      expect(Number((await arDiffs(tx, w)).none) - Number(before.none)).toBe(100);
      const text = csv(namesParty(w, 'IMP-1'));
      const approved = await dryRun(tx, text);
      expect(approved.plan.rows.map(verdict)).toEqual(['repair party-adjust']);
      await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => apply(tx, text, approved));
      expect(await arDiffs(tx, w)).toEqual({ customer: '0.00', none: before.none });
      expect(await journalOf(tx, 'IMP-1')).toMatchObject({ sourceType: 'MANUAL' });
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.customer.id } })).receivableOutstanding.toFixed(2)).toBe('100.00');
      expect((await manualPartyAdjustments(tx, 'AR', [w.customer.id])).get(w.customer.id)?.toFixed(2)).toBe('100.00');
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(i) leaves a journal alone that would widen a party difference, also one that only does so after the one before it', async () => {
    await inWorld(async (tx, w) => {
      await importWithoutParty(tx, w, 300);
      // As a document the ledger side alone moves: right for the invoice that is missing there, wrong for anything beyond it.
      await invoice(tx, w, 100);
      const { plan } = await dryRun(tx, csv(...['A', 'B', 'C'].map((key) => namesParty(w, key, 100, { kind: key === 'C' ? 'party-adjust' : 'doc' }))));
      expect(plan.rows.map(verdict)).toEqual(['repair doc', 'review impact-worse', 'repair party-adjust']);
      expect(plan.rows.map((r) => impacts(r)[1])).toEqual(['AR -100.00 -> 0.00', 'AR 0.00 -> 100.00', 'AR 0.00 -> 0.00']);
      const text = csv(...['A', 'B', 'C'].map((key) => namesParty(w, key, 100, { kind: key === 'C' ? 'party-adjust' : 'doc' })));
      const { outcomes } = await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => run(tx, text));
      expect(outcomes.map((o) => o.key)).toEqual(['A', 'C']);
      expect(await journalOf(tx, 'B')).toBeNull();
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(i) does not pass a difference of the party by: party-adjust waits where kind doc would close it', async () => {
    await inWorld(async (tx, w) => {
      const before = await arDiffs(tx, w);
      await importWithoutParty(tx, w);
      await invoice(tx, w, 100);
      // Posted as party-adjust the Customer would owe 200 on one invoice of 100, still 100 apart from the ledger.
      const { plan, manifest } = await dryRun(tx, csv(namesParty(w, 'IMP-1')));
      expect(plan.rows.map((r) => [verdict(r), impacts(r)[1], r.choices])).toEqual([['review kind-doc', 'AR -100.00 -> -100.00', ['skip', 'apply']]]);
      expect([String(plan.rows[0].detail.note), manifest.approvalHash]).toEqual([expect.stringContaining('take down as kind doc'), null]);
      const text = csv(namesParty(w, 'IMP-1', 100, { kind: 'doc' }));
      await assertImpactNotWorse(tx, { partyIds: [w.customer.id] }, () => run(tx, text));
      expect(await arDiffs(tx, w)).toEqual({ customer: '0.00', none: before.none });
      expect((await manualPartyAdjustments(tx, 'AR', [w.customer.id])).get(w.customer.id)?.toFixed(2) ?? '0.00').toBe('0.00');
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('empties a group account through from, and two journals cannot take the same balance', async () => {
    await inWorld(async (tx, w) => {
      const old = await leaf(tx, 'GRUP-LAMA', 'EXPENSE', 'OPERATING_EXPENSE');
      await legacyJournal(tx, w.book, { day: day('02-10'), lines: [{ accountId: old.id, debit: 100 }, { accountId: w.accounts.capital.id, credit: 100 }] });
      await tx.account.update({ where: { id: old.id }, data: { isGroup: true } });
      const from = await numberOf(tx, old.id);
      const move = (key: string, amount: number, cells: Cells = { from: 'yes' }) => group(key, [[from, -amount, cells], [w.number.expense, amount]], { origin_fy: w.yearName });
      const text = csv(move('G-1', 60), move('G-2', 60), move('G-3', 40), move('G-4', 40, {}));
      const { plan } = await dryRun(tx, text);
      expect(plan.rows.map((r) => `${verdict(r)} ${String(r.detail.note).split(':')[0]}`)).toEqual([
        'repair doc null', 'review refused REPAIR_FROM_EXCEEDS_BALANCE', 'repair doc null', 'review refused ACCOUNT_GROUP',
      ]);
      await run(tx, text);
      const [left] = await tx.$queryRaw<{ net: string }[]>`SELECT SUM(debit - credit)::text AS net FROM accounting_ledger_entries WHERE account_id = ${old.id} AND NOT is_cancelled`;
      expect(Number(left.net)).toBe(0);
      await tx.account.update({ where: { id: old.id }, data: { isGroup: false } });
    });
  });

  it('(e) posts the correction 11.L1 proposes for a closed year against Retained Earnings and leaves that year as it is', async () => {
    await inWorld(async (tx, w) => {
      const old = await staleSale(tx, w, 70);
      // An open-year journal with one ledger row, the income, stamped with the year that closes.
      const mixed = await staleSale(tx, w, 70, [undefined, w.closed.id], w.book);
      await closeFixtureYear(tx, w.closed.id);
      const text = await staleVoidProposal(tx, w, [old.id, mixed.id], 70);
      expect(await arDiffs(tx, w)).toMatchObject({ customer: '140.00' });

      const approved = await dryRun(tx, text);
      expect(approved.plan.rows.map((r) => [verdict(r), r.originClosed, r.detail.finding_state])).toEqual([['repair doc', true, 'open'], ['repair doc', true, 'open']]);
      const revenue = await balance(tx, w.accounts.revenue.id);
      await assertClosedYearUntouched(tx, [w.closed.id], () => apply(tx, text, approved));
      const journal = await journalOf(tx, `JE-${old.id}`);
      const retained = await mappedAccount(tx, 'RETAINED_EARNINGS');
      expect(journal?.items.map((i) => [i.accountId, i.partyId, i.debit.toFixed(2), i.credit.toFixed(2)]).sort()).toEqual([
        [w.accounts.receivable.id, w.customer.id, '0.00', '70.00'], [retained.id, null, '70.00', '0.00'],
      ].sort());
      expect(journal?.fiscalYearId).toBe(w.fy.id);
      expect(await balance(tx, w.accounts.revenue.id)).toBe(revenue);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(e) takes the unedited proposal for two incomes of the same amount, and lets the accountant choose each of them', async () => {
    await inWorld(async (tx, w) => {
      const service = await leaf(tx, 'JASA-LAMA', 'REVENUE', 'REVENUE', 'OPERATING');
      const incomes = [w.accounts.revenue.id, service.id];
      const lines = [{ accountId: w.accounts.receivable.id, debit: 200, partyId: w.customer.id }, ...incomes.map((accountId) => ({ accountId, credit: 100 }))];
      const old = await legacyJournal(tx, w.closedBook, { day: `${CLOSED}-02-01`, status: 'Cancelled', lines });
      await closeFixtureYear(tx, w.closed.id);
      const serviceNumber = await numberOf(tx, service.id);
      const text = await staleVoidProposal(tx, w, [old.id], 200, [w.number.revenue, serviceNumber]);
      expect(await verdicts(tx, text)).toEqual(['repair doc']);
      const lineOf = `,yes,${serviceNumber},proposed,`;
      expect(text.split(lineOf)).toHaveLength(2);
      await run(tx, text.replace(lineOf, `${lineOf}counter:${serviceNumber}`));
      const journal = await journalOf(tx, `JE-${old.id}`);
      const retained = await mappedAccount(tx, 'RETAINED_EARNINGS');
      expect(journal?.items.map((i) => [i.accountId, i.debit.toFixed(2), i.credit.toFixed(2)]).sort()).toEqual([
        [w.accounts.receivable.id, '0.00', '200.00'], [retained.id, '100.00', '0.00'], [service.id, '100.00', '0.00'],
      ].sort());
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(e) income or expense of a closed year needs counter:<account>, and no journal is dated in a closed or locked period', async () => {
    await inWorld(async (tx, w) => {
      await closeFixtureYear(tx, w.closed.id);
      const origin = { origin_fy: w.closed.name, origin_closed: 'yes' };
      const chosen = { decision: `counter:${w.number.expense}` };
      const pair = (key: string, account: string, cells: Cells = {}, over: Cells = {}) => group(key, [[account, 5, cells], [w.number.capital, -5]], { ...origin, ...over });
      const text = csv(
        pair('P-1', w.number.expense), pair('P-2', w.number.expense, {}, { origin_closed: 'no' }), pair('P-3', w.number.expense, chosen), pair('P-4', w.number.retained, chosen),
        pair('P-5', w.number.retained), pair('P-6', w.number.payable, chosen), pair('P-7', w.number.expense, {}, { origin_fy: '', origin_closed: 'no' }),
        pair('P-8', w.number.retained, {}, { date: `${CLOSED}-06-01` }), pair('P-9', w.number.retained, {}, { date: day('01-15') }), pair('P-A', w.number.retained, {}, { date: day('06-16') }),
      );
      await tx.$executeRaw`INSERT INTO period_lock (id, lock_date, updated_at) VALUES (1, ${day('01-31')}::date, now()) ON CONFLICT (id) DO UPDATE SET lock_date = EXCLUDED.lock_date`;
      const { plan } = await dryRun(tx, text);
      expect(plan.rows.map(verdict)).toEqual([
        'review refused', 'review refused', 'repair doc', 'repair doc', 'repair doc', 'review unresolved', 'review origin-missing',
        'closed-year date-closed', 'period-locked date-closed', 'review date-ahead',
      ]);
      expect(plan.rows.slice(0, 2).map((r) => String(r.detail.note).split(':')[0])).toEqual(['REPAIR_CLOSED_YEAR_PL', 'REPAIR_CLOSED_YEAR_PL']);
      await run(tx, text);
      const debited = async (key: string) => (await journalOf(tx, key))?.items.find((i) => !i.debit.isZero())?.accountId;
      expect([await debited('P-3'), await debited('P-4')]).toEqual([w.accounts.expense.id, w.accounts.expense.id]);
      expect(await debited('P-5')).toBe((await mappedAccount(tx, 'RETAINED_EARNINGS')).id);
    });
  });

  it('refuses cash and inventory lines, held or not, and names what the file gets wrong', async () => {
    await inWorld(async (tx, w) => {
      const stock = (await mappedAccount(tx, 'INVENTORY')).accountNumber;
      const to = (key: string, account: string, over: Cells = {}, cells: Cells = {}) => group(key, [[account, 5, cells], [w.number.capital, -5]], over);
      const { plan } = await dryRun(tx, csv(
        to('K-1', w.number.cash, { status: 'review' }), to('K-2', w.number.cash), to('K-3', stock, { status: 'review' }), to('K-4', stock), to('K-5', 'IT-9.99'),
        to('K-6', w.number.receivable), to('K-7', w.number.receivable, {}, { party_code: 'Tidak Ada' }), to('K-8', w.number.capital, { origin_fy: 'TB-TIDAK-ADA' }),
      ));
      expect(plan.rows.map((r) => `${verdict(r)} ${String(r.detail.note).split(':')[0]}`)).toEqual([
        expect.stringMatching(/^review held-by-script/), 'review refused REPAIR_CASH_ACCOUNT', expect.stringMatching(/^review held-by-script/), 'review refused REPAIR_INVENTORY_ACCOUNT',
        'review unresolved unknown account IT-9.99', 'review refused REPAIR_PARTY_REQUIRED', expect.stringMatching(/^review unresolved Pihak "Tidak Ada" tidak ditemukan/),
        'review unresolved unknown fiscal year TB-TIDAK-ADA',
      ]);
    });
  });

  it('refuses a bank account that left the CASH role', async () => {
    await inWorld(async (tx, w) => {
      const bank = await leaf(tx, 'BANK-TUTUP', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      const text = csv(group('K-9', [[w.number.capital, 5], [await numberOf(tx, bank.id), -5]]));
      expect(await verdicts(tx, text)).toEqual(['repair doc']);
      await insertRow(tx, 'bank_reconciliations', { account_id: bank.id, statement_date: day('02-28'), statement_balance: 0, status: 'Completed', created_by: w.userId, updated_at: 'now' });
      const { plan } = await dryRun(tx, text);
      expect(plan.rows.map((r) => `${verdict(r)} ${String(r.detail.note).split(':')[0]}`)).toEqual(['review refused REPAIR_CASH_ACCOUNT']);
    });
  });

  it('asks before it posts to 6.1 where 6.10 exists: a spreadsheet drops the last zero', async () => {
    await inWorld(async (tx, w) => {
      const [internet, holiday] = [await tx.account.findUniqueOrThrow({ where: { accountNumber: '6.1' } }), await tx.account.findUniqueOrThrow({ where: { accountNumber: '6.10' } })];
      const to = (key: string, account: string, cells: Cells = {}) => group(key, [[account, 5, cells], [w.number.capital, -5]], { origin_fy: w.yearName });
      const text = csv(to('Z-1', '6.1'), to('Z-2', '6.10'), to('Z-3', w.number.retained, { decision: 'counter:6.1' }));
      const { plan, manifest } = await dryRun(tx, text);
      expect([plan.rows.map(verdict), manifest.approvalHash]).toEqual([['review account-unclear', 'repair doc', 'repair doc'], null]);
      expect(plan.rows[0].detail.note).toContain(`6.1 ${internet.name} or 6.10 ${holiday.name}`);
      // Left blank it is not posted; the decision on the key posts it.
      expect(statuses((await dryRun(tx, text, { decisions: {} })).matches)).toMatchObject({ 'Z-1': 'skipped-by-decision', 'Z-2': 'apply' });
      await apply(tx, text, await dryRun(tx, text, { decisions: { 'Z-1': 'apply' } }));
      expect((await journalOf(tx, 'Z-1'))?.items.some((i) => i.accountId === internet.id)).toBe(true);
    });
  });

  it('(b) (g) (i) takes a register account only closer to its register', async () => {
    await inWorld(async (tx, w) => {
      const before = await registerDifferences(tx, day('12-31'), ['guarantees']);
      vi.useFakeTimers({ toFake: ['Date'], now: NOW });
      try { await depositGuarantee(w, { day: day('02-01'), amount: 500 }); } finally { vi.useRealTimers(); }
      await postReportJournal(tx, w, { at: day('02-10'), lines: [{ accountId: w.registers.guarantee.id, debit: 50 }, { accountId: w.accounts.capital.id, credit: 50 }], accountRule: DOCUMENT_RULE });
      await expect(assertRegistersMatchGl(tx, day('12-31'), { registers: ['guarantees'], before })).rejects.toThrow('0.00 -> 50.00');
      const move = (key: string, amount: number) => group(key, [[w.number.guarantee, amount], [w.number.capital, -amount]]);
      const text = csv(move('R-1', 10), move('R-2', -50), move('R-3', -50));
      const approved = await dryRun(tx, text);
      expect(approved.plan.rows.map((r) => `${verdict(r)} ${impacts(r)}`)).toEqual([
        'review register-worse PROJECT_GUARANTEE 50.00 -> 60.00', 'repair doc PROJECT_GUARANTEE 50.00 -> 0.00', 'review register-worse PROJECT_GUARANTEE 0.00 -> -50.00',
      ]);
      await assertImpactNotWorse(tx, { partyIds: [], registers: { names: ['guarantees'], day: day('12-31') } }, () => apply(tx, text, approved));
      await assertRegistersMatchGl(tx, day('12-31'), { registers: ['guarantees'], before });
    });
  });

  it('sends a proposal on the employee reimbursement payable to nobody: no script corrects that account', async () => {
    await inWorld(async (tx, w) => {
      const line = (accountNumber: string, debit: number, credit: number) => ({ kind: 'doc' as const, accountNumber, debit: money(debit), credit: money(credit) });
      const row: RepairPlanRow = {
        key: 'JE-1', cls: 'closed-year', action: 'void-ale', fingerprint: 'uji', fiscalYear: w.closed.name, yearClosed: true, originFiscalYear: w.closed.name, originClosed: true,
        amount: money(10), detail: {}, correction: [line(await numberOf(tx, w.registers.reimbursePayable.id), 0, 10), line(w.number.capital, 10, 0)],
      };
      const [first] = await correctionRows(tx, 'e11-ale-stale-void', [row]);
      expect([first.status, first.finding]).toEqual(['review', expect.stringContaining('no script corrects it')]);
      expect(first.finding).not.toContain('e11-employee-advance');
    });
  });

  it('(c) a key is posted once: a second run changes nothing, and other lines under it are not posted', async () => {
    await inWorld(async (tx, w) => {
      await importWithoutParty(tx, w);
      const text = csv(namesParty(w, 'IMP-1'));
      await run(tx, text);
      const { plan } = await dryRun(tx, text);
      expect(plan.rows.map((r) => [verdict(r), r.detail.document])).toEqual([['handled-elsewhere already-posted', (await journalOf(tx, 'IMP-1'))?.entryNumber]]);
      await assertRepairIdempotent(script(text), input(), tx);
      expect(await repairJournals(tx)).toBe(1);
      for (const other of [namesParty(w, 'IMP-1', 90), namesParty(w, 'IMP-1', 100, { kind: 'doc' })]) expect(await verdicts(tx, csv(other))).toEqual(['review posted-differently']);
    });
  });

  it('(c) a finding corrected under one key waits for a decision under another, in a later file and in the same one', async () => {
    await inWorld(async (tx, w) => {
      const { number } = await invoice(tx, w, 100, w.accounts.expense.id);
      await legacyJournal(tx, w.book, { day: day('02-01'), lines: [{ accountId: w.accounts.receivable.id, debit: 100, partyId: w.customer.id }, { accountId: w.accounts.expense.id, credit: 100 }] });
      const move = (key: string, over: Cells = {}) =>
        group(key, [[w.number.expense, 100], [w.number.revenue, -100]], { finding: `8.0a:sales-accounts:${number}`, origin_fy: w.yearName, ...over });
      const both = await dryRun(tx, csv(move('REV-1'), move('SI-1', { finding: `8.0a:sales-accounts: ${number} (lihat memo)` })));
      expect(both.plan.rows.map((r) => [verdict(r), r.detail.finding_state])).toEqual([['repair doc', 'open'], ['review finding-corrected', 'open']]);
      expect(both.plan.rows[1].detail.note).toContain('key REV-1 of this file');

      await run(tx, csv(move('SI-1')));
      const { entryNumber } = (await journalOf(tx, 'SI-1'))!;
      // The audit reads the account of the invoice line, so it goes on reporting the invoice.
      const later = csv(move('REV-1'), move('MEMO-1', { finding: 'uji tangan' }));
      const { plan } = await dryRun(tx, later);
      expect(plan.rows.map((r) => [verdict(r), r.detail.finding_state])).toEqual([['repair doc', 'unchecked'], ['review finding-corrected', 'corrected']]);
      expect(plan.rows[1].detail.note).toContain(`${entryNumber} (key SI-1)`);
      await apply(tx, later, await dryRun(tx, later, { decisions: {} }));
      expect(await journalOf(tx, 'REV-1')).toBeNull();
      await apply(tx, later, await dryRun(tx, later, { decisions: { 'REV-1': 'apply' } }));
      expect(await journalOf(tx, 'REV-1')).not.toBeNull();
      expect((await loadRepairDecisions(tx, 'e11-correction-journals')).get('REV-1')?.decision).toBe('apply');
    });
  });

  it('a file with one unbalanced journal is refused before anything is written', async () => {
    await inWorld(async (tx, w) => {
      await importWithoutParty(tx, w);
      const good = namesParty(w, 'IMP-1');
      const approved = await dryRun(tx, csv(good));
      const broken = csv(good, group('X-1', [[w.number.capital, 5], [w.number.payable, -4, { party_code: w.supplier.id }]]));
      const audits = await tx.auditLog.count();
      await expect(dryRun(tx, broken)).rejects.toThrow('X-1: Jurnal tidak seimbang');
      await expect(apply(tx, broken, approved)).rejects.toThrow('X-1: Jurnal tidak seimbang');
      expect([await repairJournals(tx), await tx.auditLog.count()]).toEqual([0, audits]);
    });
  });

  it('(d) (h) skips a key whose lines, decision or ledger changed after the dry run', async () => {
    await inWorld(async (tx, w) => {
      await staleSale(tx, w, 30, undefined, w.book);
      await closeFixtureYear(tx, w.closed.id);
      const origin = { origin_fy: w.closed.name, origin_closed: 'yes' };
      const retained = (cells: Cells = {}) => group('D-1', [[w.number.retained, 5, cells], [w.number.capital, -5]], origin);
      const other = (key: string, amount: number) => group(key, [[w.number.capital, amount], [w.number.retained, -amount]]);
      const takes = group('D-3', [[w.number.receivable, -30, { party_code: w.customer.id }], [w.number.capital, 30]]);
      const approved = await dryRun(tx, csv(retained(), other('D-2', 5), takes, other('D-4', 5)));
      expect(approved.plan.rows.map(verdict)).toEqual(Array(4).fill('repair doc'));
      // The Customer's difference is settled by someone else meanwhile.
      await invoice(tx, w, 30);
      const { matches } = await apply(tx, csv(retained({ decision: `counter:${w.number.expense}` }), other('D-2', 6), takes, other('D-4', 5)), approved);
      expect(statuses(matches)).toEqual({ 'D-1': 'changed-since-plan', 'D-2': 'changed-since-plan', 'D-3': 'changed-since-plan', 'D-4': 'apply' });
      expect(await repairJournals(tx)).toBe(1);
    });
  });

  it('(d) judges the keys again under the locks: one that changed after the plan was read is left out, the others are posted', async () => {
    await inWorld(async (tx, w) => {
      await importWithoutParty(tx, w);
      await staleSale(tx, w, 30, undefined, w.book);
      const takes = group('D-1', [[w.number.receivable, -30, { party_code: w.customer.id }], [w.number.capital, 30]]);
      const text = csv(takes, namesParty(w, 'D-2', 100, { kind: 'party-adjust' }), group('D-3', [[w.number.capital, 5], [w.number.retained, -5]]));
      const approved = await dryRun(tx, text);
      expect(approved.plan.rows.map(verdict)).toEqual(['repair doc', 'repair party-adjust', 'repair doc']);
      const plain = script(text);
      const interrupted: RepairScript = {
        ...plain,
        step: {
          ...plain.step,
          // Someone settles the Customer's difference, and empties the rows without a party.
          lock: async (batch, items) => {
            await plain.step.lock(batch, items);
            await invoice(batch, w, 30);
            await legacyJournal(batch, w.book, { day: day('03-01'), lines: [{ accountId: w.accounts.capital.id, debit: 100 }, { accountId: w.accounts.receivable.id, credit: 100 }] });
          },
        },
      };
      const { matches, outcomes } = await runRepairInTx(interrupted, { mode: 'apply', now: NOW, approved }, tx);
      expect(statuses(matches)).toEqual({ 'D-1': 'apply', 'D-2': 'apply', 'D-3': 'apply' });
      expect(statuses(outcomes)).toEqual({ 'D-1': 'changed-since-plan', 'D-2': 'changed-since-plan', 'D-3': 'applied' });
      expect([await journalOf(tx, 'D-1'), await journalOf(tx, 'D-2'), await repairJournals(tx)]).toEqual([null, null, 1]);
      await assertArApClean(tx, [w.customer.id]);
    });
  });

  it('(h) shows the differences the decisions leave, and refuses to skip a key another one was judged on', async () => {
    await inWorld(async (tx, w) => {
      const base = Number((await arDiffs(tx, w)).none);
      await importWithoutParty(tx, w, 300);
      const text = csv(namesParty(w, 'IMP-1'), namesParty(w, 'IMP-2', 200));
      const bucket = (r: { impact?: RepairPlanRow['impact'] | readonly unknown[] }) => impacts(r as RepairPlanRow)[0];
      const shown = (from: number, to: number) => `AR ${(base + from).toFixed(2)} -> ${(base + to).toFixed(2)}`;
      const all = await dryRun(tx, text);
      expect(all.effective.map(bucket)).toEqual([shown(300, 200), shown(200, 0)]);
      const approved = await dryRun(tx, text, { decisions: { 'IMP-1': 'skip' } });
      expect(approved.effective.map((r) => [r.item.row.key, bucket(r)])).toEqual([['IMP-2', shown(300, 100)]]);
      await apply(tx, text, approved);
      expect(Number((await arDiffs(tx, w)).none)).toBe(base + 100);

      // B is right as party-adjust only once A has closed the difference of the Customer.
      await importWithoutParty(tx, w, 100);
      await invoice(tx, w, 100);
      const linked = csv(namesParty(w, 'A', 100, { kind: 'doc' }), namesParty(w, 'B'));
      expect(await verdicts(tx, linked)).toEqual(['repair doc', 'repair party-adjust']);
      await expect(dryRun(tx, linked, { decisions: { A: 'skip' } })).rejects.toThrow('would not be posted: B.');
      expect((await dryRun(tx, linked, { decisions: { A: 'skip', B: 'skip' } })).effective).toEqual([]);
    });
  });

  it('(h) records a key the accountant leaves out, and refuses decisions other than those of the second dry run', async () => {
    await inWorld(async (tx, w) => {
      const pair = (key: string, over: Cells = {}) => group(key, [[w.number.capital, 5], [w.number.retained, -5]], over);
      const text = csv(pair('S-1', { decision: 'skip' }), pair('S-2'), pair('S-3'));
      const first = await dryRun(tx, text);
      expect([first.plan.rows.map(verdict), first.manifest.approvalHash]).toEqual([['review skipped-in-file', 'repair doc', 'repair doc'], null]);
      const approved = await dryRun(tx, text, { decisions: { 'S-1': 'skip', 'S-2': 'apply', 'S-3': 'skip' } });
      const changed = { mode: 'apply' as const, now: NOW, approved, decisions: { 'S-1': 'skip', 'S-2': 'apply', 'S-3': 'apply' } };
      await expect(runRepairInTx(script(text), changed, tx)).rejects.toThrow('the decisions differ from those of the dry run');
      expect(await repairJournals(tx)).toBe(0);
      const { matches } = await apply(tx, text, approved);
      expect(statuses(matches)).toEqual({ 'S-1': 'skipped-by-decision', 'S-2': 'apply', 'S-3': 'skipped-by-decision' });
      const recorded = await loadRepairDecisions(tx, 'e11-correction-journals');
      expect([recorded.get('S-1')?.decision, recorded.get('S-3')?.decision, await repairJournals(tx)]).toEqual(['skip', 'skip', 1]);
    });
  });

  it('(f) the undo voids the journals, gives the party its outstanding back, and uses the approval up', async () => {
    await inWorld(async (tx, w) => {
      await importWithoutParty(tx, w);
      const snapshot = async () => ({
        ar: await arDiffs(tx, w), party: await tx.party.findUniqueOrThrow({ where: { id: w.customer.id }, select: { receivableOutstanding: true, outstandingAmount: true } }),
        balances: [await balance(tx, w.accounts.receivable.id), await balance(tx, w.accounts.capital.id)], posted: (await journalOf(tx, 'IMP-1')) !== null,
        ledger: await tx.accountingLedgerEntry.findMany({ where: { fiscalYearId: w.fy.id, isCancelled: false }, orderBy: { id: 'asc' } }),
      });
      const text = csv(namesParty(w, 'IMP-1'));
      await assertUndoRestores(script(text), input(), tx, snapshot);
      // A new dry run gets an approval of its own.
      expect((await run(tx, text)).outcomes).toEqual([{ key: 'IMP-1', status: 'applied' }]);
    });
  });

  it('(e) (f) the undo is refused once a ledger row of the journal is in a closed year, or the journal is gone', async () => {
    await inWorld(async (tx, w) => {
      const text = csv(group('U-1', [[w.number.capital, 5], [w.number.retained, -5]]));
      const { runId } = await run(tx, text);
      const { id } = (await journalOf(tx, 'U-1'))!;
      const undo = () => runRepairInTx(script(text), { mode: 'undo', now: NOW, runId }, tx);
      const [row] = await tx.accountingLedgerEntry.findMany({ where: { referenceId: id }, take: 1 });
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${w.closed.id} WHERE id = ${row.id}`;
      await closeFixtureYear(tx, w.closed.id);
      await expect(undo()).rejects.toThrow('sudah ditutup');
      await tx.$executeRaw`UPDATE accounting_ledger_entries SET fiscal_year_id = ${w.fy.id} WHERE id = ${row.id}`;
      await tx.$executeRaw`UPDATE journal_entries SET status = 'Cancelled' WHERE id = ${id}`;
      await expect(undo()).rejects.toThrow('changed-since-repair');
      await tx.$executeRaw`UPDATE journal_entries SET status = 'Submitted' WHERE id = ${id}`;
      await undo();
      expect(await journalOf(tx, 'U-1')).toBeNull();
    });
  });

  it('(f) the undo takes the AR account before the others, as the documents do, and holds none of them while it waits', async () => {
    const user = await pool.connect();
    const lockOne = (id: string, wait = '') => user.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE ${wait}`, [id]);
    try {
      await prisma.$transaction(async (tx) => {
        const [low] = await tx.account.findMany({ orderBy: { id: 'asc' }, take: 1 });
        const [ar] = await tx.account.findMany({ orderBy: { id: 'desc' }, take: 1 });
        await mapRegisterRole(tx, 'AR', ar.id);
        const fy = await createFiscalYear(tx, { year: Y });
        const { id: userId } = await tx.user.findFirstOrThrow();
        const journal = await legacyJournal(tx, { fyId: fy.id, userId }, { day: day('02-01'), lines: [{ accountId: low.id, debit: 5 }, { accountId: ar.id, credit: 5 }] });
        await user.query('BEGIN');
        await lockOne(ar.id);
        const { rows: [{ pid }] } = await user.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const items = [{ entityId: journal.id } as RepairItemRecord];
        const locking = correctionJournalsUndo['void-journal']!.lock!(tx, items, items);
        try {
          await vi.waitFor(async () => {
            const { rows } = await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
            expect(rows).toHaveLength(1);
          }, { timeout: 10_000 });
          await lockOne(low.id, 'NOWAIT');
        } finally {
          await user.query('ROLLBACK');
          await locking;
        }
        throw new RollbackSentinel();
      }, { timeout: 60_000 }).catch((e: unknown) => { if (!(e instanceof RollbackSentinel)) throw e; });
    } finally {
      user.release();
    }
  });

  it('--phase party takes the journals on parties and from lines, --phase rest the others', async () => {
    await inWorld(async (tx, w) => {
      await importWithoutParty(tx, w);
      const text = csv(namesParty(w, 'A'), group('B', [[w.number.capital, 5], [w.number.retained, -5]]));
      expect(await verdicts(tx, text, { phase: 'party' })).toEqual(['repair party-adjust', 'handled-elsewhere other-phase']);
      expect(await verdicts(tx, text, { phase: 'rest' })).toEqual(['handled-elsewhere other-phase', 'repair doc']);
      await expect(dryRun(tx, text, { phase: 'semua' })).rejects.toThrow('--phase is party or rest');
      await expect(runRepairInTx(script(text), { mode: 'dry-run', now: NOW }, tx)).rejects.toThrow('--plan <corrections.csv> is missing');
    });
  });

  it('does not correct a finding its source no longer reports', async () => {
    await inWorld(async (tx, w) => {
      const { id } = await legacyJournal(tx, w.book, { day: day('02-01'), lines: [{ accountId: w.accounts.capital.id, debit: 5 }, { accountId: w.accounts.cash.id, credit: 5 }] });
      const pair = (key: string, finding: string) => group(key, [[w.number.capital, 5], [w.number.retained, -5]], { finding });
      const { plan } = await dryRun(tx, csv(
        pair('F-1', `e11-ale-resync:JE-${id}`), pair('F-2', '8.0a:sales-accounts:SI-SUDAH-BENAR'), pair('F-3', '7.0:legacy-revisions:PI-TIDAK-ADA'),
        pair('F-4', `e2-party-opening-audit:${w.supplier.id}`), pair('F-5', 'memo akuntan uji'),
      ));
      expect(plan.rows.map((r) => `${verdict(r)} ${r.detail.finding_state}`)).toEqual([...Array(4).fill('review finding-gone gone'), 'repair doc unchecked']);
    });
  });
});
