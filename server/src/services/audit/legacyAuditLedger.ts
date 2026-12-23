// The readiness and class-forecast sections of the audit of old ledger data (plan step 11, PR-11.0a).
//   readiness       what every detection check of the health page and the year close finds today, as rows
//                   with stable keys, so the run after each stage of the data runbook can be compared
//                   with the one before it; every check has a `total` row, also when it finds nothing
//   class-forecast  how many findings of the three ledger repairs (11.L1, 11.L2, 11.L3) could be written
//                   and how many touch a closed or locked period, by the period rule of plan §2.4
// Both only call the existing finders; there is no detection SQL here.

import { Prisma } from '@prisma/client';
import { businessDay } from '../../utils/periodGuard';
import { findFixedAssetRegisterDiffs } from '../assets/fixedAssetRegisterCheck';
import { findEmployeeAdvanceDiffs } from '../employeeAdvanceCheck';
import { findGuaranteeRegisterDiffs } from '../guarantees/guaranteeRegisterCheck';
import { findInventoryGlDiffs } from '../inventory/inventoryGlCheck';
import { findAleFiscalYearMismatches, type AleFiscalYearMismatch } from '../ledger/aleFiscalYearCheck';
import { findAleJournalMismatches, type AleMismatchCause } from '../ledger/aleSyncCheck';
import { findApSubledgerDiffs, findArSubledgerDiffs, findCustomerDepositDiffs, type PartySubledgerDiff } from '../ledger/arSubledgerCheck';
import { findAccountBalanceDrift } from '../ledger/storedBalances';
import { computePartyOutstandingDrift } from '../partyOutstandingDrift';
import { findVendorDepositDiffs } from '../purchasing/purchaseSubledgerCheck';
import { compareAgingToGl, compareReports, findStoredOutstandingDiffs } from '../reports/reportsAgree';
import { systemAccounts } from '../systemAccounts';
import { finding, guarded, loadAuditYears, yearOn, type AuditYear, type LegacyFinding, type Tx } from './legacyAuditTypes';

type Money = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);

/** One row per group of `items`, with how many there are and the sum of their amounts. */
function grouped<T>(cause: string, items: readonly T[], keyOf: (t: T) => string, amountOf: (t: T) => Money, rest: (first: T) => Partial<LegacyFinding>): LegacyFinding[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const own = groups.get(keyOf(item));
    if (own) own.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, own]) => finding(cause, {
    ...rest(own[0]!), key, count: own.length, amount: own.reduce((s, t) => s.add(amountOf(t)), ZERO).toFixed(2),
  }));
}

const openOrClosed = (closed: boolean): string => (closed ? 'closed' : 'open');

interface RegisterDiff { accountId: string; accountNumber: string; name: string; gl: Money; register: Money; difference: Money; note?: string }

const registerRows = (cause: string, diffs: readonly RegisterDiff[]): LegacyFinding[] => diffs.map((d) => finding(cause, {
  key: d.note ? `${d.accountId}/${d.note}` : d.accountId, document: d.accountNumber, who: d.name, amount: d.difference.toFixed(2),
  detail: `ledger ${d.gl.toFixed(2)}, register ${d.register.toFixed(2)}${d.note ? `; ${d.note}` : ''}`,
}));

const partyRows = (cause: string, diffs: readonly PartySubledgerDiff[]): LegacyFinding[] => diffs.map((d) => finding(cause, {
  key: d.partyId ?? 'none', who: d.partyName, amount: d.difference.toFixed(2), detail: `ledger ${d.gl.toFixed(2)}, documents ${d.subledger.toFixed(2)}`,
}));

async function aleVsJournal(tx: Tx): Promise<LegacyFinding[]> {
  const { rows } = await findAleJournalMismatches(tx, {});
  return grouped('ale-vs-journal', rows, (r) => `${r.cause}/${r.fiscalYearName ?? 'none'}/${openOrClosed(r.yearClosed)}`, (r) => r.difference,
    (r) => ({ document: r.cause, fiscalYear: r.fiscalYearName, detail: `journal(s); a touched year is ${openOrClosed(r.yearClosed)}` }));
}

async function aleFiscalYear(tx: Tx): Promise<LegacyFinding[]> {
  const { rows } = await findAleFiscalYearMismatches(tx);
  const closed = (r: (typeof rows)[number]) => openOrClosed(r.storedYearClosed || r.expectedYearClosed === true);
  return grouped('ale-fiscal-year', rows, (r) => `${r.storedYear}/${r.expectedYear ?? 'none'}`, (r) => r.debit,
    (r) => ({ fiscalYear: r.storedYear, detail: `journal(s) dated in ${r.expectedYear ?? 'no fiscal year'}; a touched year is ${closed(r)}` }));
}

async function inventoryVsGl(tx: Tx): Promise<LegacyFinding[]> {
  const { accounts } = await findInventoryGlDiffs(tx);
  return accounts
    .filter((a) => [a.difference, a.nonJournalOther, a.docTypedDuplicate, a.phantomQtyValue].some((v) => v !== null && !v.isZero()))
    .map((a) => finding('inventory-vs-gl', {
      key: a.accountId ?? '', document: a.accountNumber, who: a.name, amount: a.difference.toFixed(2),
      detail: `ledger ${a.gl.toFixed(2)}, value book ${a.bookValue.toFixed(2)}, delivered not invoiced ${a.doUninvoiced.toFixed(2)}; `
        + `nonJournalOther ${a.nonJournalOther.toFixed(2)}, docTypedDuplicate ${a.docTypedDuplicate.toFixed(2)}, phantomQtyValue ${a.phantomQtyValue?.toFixed(2) ?? '-'}`,
    }));
}

async function partyDrift(tx: Tx): Promise<LegacyFinding[]> {
  // The same rows as the health check Party Outstanding Drift: the stored columns, not the ledger side.
  const rows = (await computePartyOutstandingDrift(tx))
    .filter((r) => [r, r.receivable, r.payable].some((s) => Number(s.storedMinusExpected) !== 0));
  return rows.map((r) => finding('party-drift', {
    key: r.partyId, who: r.name, amount: r.storedMinusExpected,
    detail: `receivable stored ${r.receivable.stored} expected ${r.receivable.expected}, payable stored ${r.payable.stored} expected ${r.payable.expected}`,
  }));
}

async function reportsAgree(tx: Tx, today: string): Promise<LegacyFinding[]> {
  const reports = (await compareReports(tx, today)).filter((c) => !c.difference.isZero()).map((c) => finding('reports-agree', {
    key: c.key, amount: c.difference.toFixed(2), detail: `${c.value.toFixed(2)} against ${c.counterpart.toFixed(2)}`,
  }));
  const aging = (await compareAgingToGl(tx, today)).filter((s) => s.parties.length > 0).map((s) => finding('reports-agree', {
    key: `aging/${s.side}`, count: s.parties.length, amount: s.difference.toFixed(2), detail: `party row(s) with a difference; ledger ${s.gl.toFixed(2)}, aging ${s.rebuilt.toFixed(2)}`,
  }));
  const stored = await findStoredOutstandingDiffs(tx, today);
  return [...reports, ...aging, ...grouped('reports-agree', stored, (d) => `outstanding/${d.side}`, (d) => d.difference,
    () => ({ detail: 'invoice(s) whose stored outstanding differs from the rebuilt one' }))];
}

const READINESS_CHECKS: ReadonlyArray<{ id: string; run(tx: Tx, today: string): Promise<LegacyFinding[]> }> = [
  { id: 'ale-vs-journal', run: aleVsJournal },
  { id: 'ale-fiscal-year', run: aleFiscalYear },
  { id: 'stored-balance-drift', run: async (tx) => (await findAccountBalanceDrift(tx)).rows.map((r) => finding('stored-balance-drift', {
    key: r.accountId, document: r.accountNumber, who: r.name, amount: r.difference.toFixed(2), detail: `stored ${r.stored.toFixed(2)}, ledger ${r.fromLedger.toFixed(2)}`,
  })) },
  { id: 'inventory-vs-gl', run: inventoryVsGl },
  { id: 'party-ar', run: async (tx) => partyRows('party-ar', await findArSubledgerDiffs(tx)) },
  { id: 'party-ap', run: async (tx) => partyRows('party-ap', await findApSubledgerDiffs(tx)) },
  { id: 'party-customer-deposit', run: async (tx) => partyRows('party-customer-deposit', await findCustomerDepositDiffs(tx)) },
  { id: 'party-vendor-deposit', run: async (tx) => partyRows('party-vendor-deposit', await findVendorDepositDiffs(tx)) },
  { id: 'party-drift', run: partyDrift },
  { id: 'reports-agree', run: reportsAgree },
  { id: 'register-fixed-assets', run: async (tx, asOf) => registerRows('register-fixed-assets', await findFixedAssetRegisterDiffs(tx, { asOf })) },
  { id: 'register-guarantees', run: async (tx, asOf) => registerRows('register-guarantees', await findGuaranteeRegisterDiffs(tx, { asOf })) },
  { id: 'register-employee-advances', run: async (tx, asOf) => registerRows('register-employee-advances', await findEmployeeAdvanceDiffs(tx, { asOf })) },
];

export const READINESS_CHECK_IDS: readonly string[] = READINESS_CHECKS.map((c) => c.id);

/** readiness: every check on its own, so one that cannot run (a role without an account) does not hide the others. */
export async function readiness(tx: Tx, today: string): Promise<LegacyFinding[]> {
  const out: LegacyFinding[] = [];
  for (const check of READINESS_CHECKS) {
    const result = await guarded(tx, () => check.run(tx, today));
    if (!result.ok) {
      out.push(finding(check.id, { key: 'failed', detail: `the check could not run: ${result.message}` }));
      continue;
    }
    const found = result.value.reduce((n, r) => n + (r.count ?? 1), 0);
    out.push(finding(check.id, { key: 'total', count: found, detail: 'finding(s)' }), ...result.value);
  }
  return out;
}

/** The classes of plan §2.4 this audit can tell without building the repair. */
export type ForecastClass = 'repair' | 'review' | 'closed-year' | 'period-locked' | 'no-fiscal-year' | 'handled-elsewhere';

/** What a repair of one journal would touch. */
export interface JournalFacts {
  /** Year the journal is booked to; null when the journal is gone. */
  fiscalYearId: string | null;
  /** The dates of the journal and of its active ledger rows. */
  dates: readonly Date[];
  /** The years stored on the journal and on its active ledger rows. */
  yearIds: readonly string[];
  touchesCash: boolean;
}

/** Period rule of plan §2.4: one closed year among the stored years or the years of the dates is enough; then the lock date. */
export function periodClass(f: JournalFacts, years: readonly AuditYear[], lockDay: string | null): ForecastClass | null {
  const stored = years.filter((y) => f.yearIds.includes(y.id));
  const dated = f.dates.map((d) => yearOn(years, d));
  if ([...stored, ...dated].some((y) => y?.isClosed)) return 'closed-year';
  if (dated.some((y) => y === null)) return 'no-fiscal-year';
  return lockDay !== null && f.dates.some((d) => businessDay(d) <= lockDay) ? 'period-locked' : null;
}

/** legacy-cxl-other: an old "-CXL" pair whose document is not an STT; e1-stt-cancel-model leaves it alone. */
export type ForecastCause = AleMismatchCause | 'legacy-cxl-other';

const ELSEWHERE: Partial<Record<ForecastCause, string>> = {
  'ledger-without-journal': 'e2-orphan-ale-repair', 'legacy-stt-pair': 'e1-stt-cancel-model',
};
const STALE_CAUSES: readonly ForecastCause[] = ['cancelled-active-ale', 'draft-with-ale', 'legacy-cxl-other'];
const REVIEW_CAUSES: readonly ForecastCause[] = ['draft-with-ale', 'legacy-cxl-other'];

/** The finder calls every "-CXL" pair legacy-stt-pair; an STT journal is numbered JV-STT... */
const forecastCause = (cause: AleMismatchCause, entryNumber: string | null): ForecastCause =>
  (cause === 'legacy-stt-pair' && !entryNumber?.startsWith('JV-STT') ? 'legacy-cxl-other' : cause);

/** Class of a journal whose ledger rows differ from its lines (11.L1, 11.L2), as far as the finders tell. */
export function mismatchClass(cause: ForecastCause, f: JournalFacts, years: readonly AuditYear[], lockDay: string | null): ForecastClass {
  if (ELSEWHERE[cause]) return 'handled-elsewhere';
  const period = periodClass(f, years, lockDay);
  if (period) return period;
  // 11.L2 rewrites a journal only in the year of its date; 11.L3 moves it there first.
  if (!STALE_CAUSES.includes(cause) && f.dates[0] && yearOn(years, f.dates[0])?.id !== f.fiscalYearId) return 'handled-elsewhere';
  return REVIEW_CAUSES.includes(cause) || f.touchesCash ? 'review' : 'repair';
}

interface FactRow { journalId: string; own: boolean; date: Date; yearId: string; cash: boolean }

async function loadFacts(tx: Tx, journalIds: readonly string[]): Promise<Map<string, JournalFacts>> {
  const ids = [...new Set(journalIds)];
  const cash = await systemAccounts.getCashAccountIds(tx);
  // The journal's own row first: dates[0] is the journal date whenever the journal exists.
  const rows = await tx.$queryRaw<FactRow[]>`
    SELECT je.id AS "journalId", true AS own, je.date, je.fiscal_year_id AS "yearId",
           EXISTS (SELECT 1 FROM journal_entry_accounts ji WHERE ji.journal_entry_id = je.id AND ji.account_id = ANY(${cash}::text[])) AS cash
      FROM journal_entries je WHERE je.id = ANY(${ids}::text[])
    UNION ALL
    SELECT ale.reference_id, false, ale.date, ale.fiscal_year_id, bool_or(ale.account_id = ANY(${cash}::text[]))
      FROM accounting_ledger_entries ale
     WHERE ale.reference_type = 'JournalEntry' AND ale.is_cancelled = false AND ale.reference_id = ANY(${ids}::text[])
     GROUP BY ale.reference_id, ale.date, ale.fiscal_year_id
     ORDER BY own DESC`;
  const byJournal = new Map<string, FactRow[]>();
  for (const r of rows) byJournal.set(r.journalId, [...(byJournal.get(r.journalId) ?? []), r]);
  return new Map([...byJournal].map(([id, own]) => [id, {
    fiscalYearId: own.find((r) => r.own)?.yearId ?? null, dates: own.map((r) => r.date), yearIds: own.map((r) => r.yearId), touchesCash: own.some((r) => r.cash),
  }]));
}

const FORECAST_NOTE: Record<ForecastClass, string> = {
  repair: 'at most: the repair also checks the source document and whether a party or register would get worse, and moves such rows to review',
  review: 'a draft, an old cancel pair of another document, or a cash or bank line: decided per row',
  'closed-year': 'touches a closed year: reported with a proposed correction, never written',
  'period-locked': 'dated on or before the lock date',
  'no-fiscal-year': 'a date no fiscal year covers',
  'handled-elsewhere': 'belongs to another repair, or waits for the fiscal year repair',
};

/** One journal can miss in several years at once; it is one candidate of the repair, with the debit of all its groups. */
function retagCandidates(misdated: readonly AleFiscalYearMismatch[]): { journalId: string; storedYears: string; debit: Money }[] {
  const byJournal = new Map<string, AleFiscalYearMismatch[]>();
  for (const m of misdated) byJournal.set(m.journalId, [...(byJournal.get(m.journalId) ?? []), m]);
  return [...byJournal].map(([journalId, own]) => ({
    journalId, storedYears: [...new Set(own.map((m) => m.storedYear))].sort().join(' + '), debit: own.reduce((s, m) => s.add(m.debit), ZERO),
  }));
}

/** class-forecast: per repair, cause, class and year of the journal, how many journals and how much. */
export async function classForecast(tx: Tx): Promise<LegacyFinding[]> {
  const years = await loadAuditYears(tx);
  const lockDate = (await tx.periodLock.findUnique({ where: { id: 1 } }))?.lockDate ?? null;
  const lockDay = lockDate ? lockDate.toISOString().slice(0, 10) : null;
  const mismatches = (await findAleJournalMismatches(tx, {})).rows;
  const misdated = (await findAleFiscalYearMismatches(tx)).rows;
  const facts = await loadFacts(tx, [...mismatches, ...misdated].map((r) => r.journalId));
  const none: JournalFacts = { fiscalYearId: null, dates: [], yearIds: [], touchesCash: false };
  const factsOf = (id: string) => facts.get(id) ?? none;

  const ledger = mismatches.map((m) => {
    const cause = forecastCause(m.cause, m.entryNumber);
    return {
      script: ELSEWHERE[cause] ?? (STALE_CAUSES.includes(cause) ? 'e11-ale-stale-void' : 'e11-ale-resync'), cause: cause as string,
      cls: mismatchClass(cause, factsOf(m.journalId), years, lockDay), year: m.fiscalYearName, amount: m.difference,
    };
  });
  const retag = retagCandidates(misdated).map((m) => ({
    script: 'e11-fiscal-year-retag', cause: 'fiscal-year-differs', cls: periodClass(factsOf(m.journalId), years, lockDay) ?? 'repair' as const,
    year: m.storedYears as string | null, amount: m.debit,
  }));
  const rows = [...ledger, ...retag];
  return [...new Set(rows.map((r) => r.cls))].sort().flatMap((cls) => grouped(cls, rows.filter((r) => r.cls === cls),
    (r) => `${r.script}/${r.cause}/${r.year ?? 'none'}`, (r) => r.amount, (r) => ({ document: r.script, fiscalYear: r.year, detail: `${r.cause}: ${FORECAST_NOTE[cls]}` })));
}
