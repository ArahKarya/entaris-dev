// Plan of a legacy data repair (plan step 11 §2.2, PR-11.F1a): the rows a script found, their class,
// and the hash an approval binds to. The names and shapes here are a contract between the step-11
// branches; extend them, never rename.
//
// A dry run reads inside readPlanTx (READ ONLY, one snapshot) and never calls a service that checks a
// period or locks rows: those take FOR SHARE locks, which a READ ONLY transaction refuses.
// periodStatusNoLock answers the same question without a lock; the apply asks it again with locks
// (assertRepairPeriodsOpen).

import { createHash } from 'node:crypto';
import { Prisma, type FiscalYear } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { assertPeriodsOpen, businessDay, fiscalYearOn, type PeriodRef } from '../../utils/periodGuard';
import type { CorrectionLine } from './repairCorrections';

export type Tx = Prisma.TransactionClient;

/** What may happen to a row (plan §2.4). Only `repair` and `irreversible`, or a row with choices, is ever written. */
export type RepairClass =
  | 'repair'
  | 'review'
  | 'closed-year'
  | 'period-locked'
  | 'no-fiscal-year'
  | 'handled-elsewhere'
  | 'irreversible';

/** Difference of one party role or register account, before and after the row. */
export interface ImpactRow {
  scope: 'party' | 'register';
  role: string;
  /** Party id, or account id of a register account. */
  key: string;
  label: string;
  before: Prisma.Decimal;
  after: Prisma.Decimal;
}

export interface RepairPlanRow {
  /** Stable between runs, segments without ':' (e.g. 'JE-<journalId>'). */
  key: string;
  cls: RepairClass;
  /** Verb of the script, e.g. 'void-ale'. */
  action: string;
  /** Subclass, e.g. 'legacy-cxl-other'. */
  cause?: string;
  /** rowFingerprint of the row's class, action and facts (ledger row ids, amounts, status, fiscal years). */
  fingerprint: string;
  /**
   * Fingerprints the row may have been approved under as well, because it is now the better state of the same
   * facts: an earlier batch of a resumed run took a difference down that the approval shows as widening. The
   * planHash does not cover them.
   */
  approvedAs?: readonly string[];
  fiscalYear: string | null;
  yearClosed: boolean;
  /** Year the error comes from (counter account rule, question #17). */
  originFiscalYear: string | null;
  originClosed: boolean;
  amount: Prisma.Decimal | null;
  /** Effect of writing the row. With more than one writing choice the script adds RepairScript.impact. */
  impact?: ImpactRow[];
  /** `impact` as the approved plan showed it, on a row judged under PlanInput.approved: the fingerprint holds that one. */
  approvedImpact?: readonly ImpactRow[];
  /** `document`, `date`, `accounts` and `party` fill their own CSV columns, the rest goes to `detail`. */
  detail: Record<string, string | number | null>;
  /**
   * Decisions the accountant may give; the first is the default. An entry ending in ':' takes a value
   * after it ('counter:' accepts 'counter:6.38'). 'skip' is always accepted. A first entry '' is no
   * default: a row left blank stays undecided and gets no decision on record.
   */
  choices?: readonly string[];
  /** Proposed correction journal for corrections.csv (repairCorrections.ts). */
  correction?: CorrectionLine[];
  /** Why the proposal may not be posted as it stands: its group gets status 'review' with this in `finding`. */
  correctionHold?: string;
}

/** A row that widens a difference, as the approved plan showed it. */
export interface ApprovedImpact {
  cause?: string;
  impact: readonly ImpactRow[];
}

export const approvedStateOf = ({ cause, impact, approvedImpact }: RepairPlanRow): ApprovedImpact => ({ cause, impact: approvedImpact ?? impact ?? [] });

/** Row key -> approved impact of the rows with this cause. */
export const approvedImpactsOf = (approved: ReadonlyMap<string, ApprovedImpact>, cause: string): Map<string, readonly ImpactRow[]> =>
  new Map([...approved].flatMap(([key, a]) => (a.cause === cause ? [[key, a.impact] as const] : [])));

export interface RepairPlan {
  script: string;
  version: number;
  rows: RepairPlanRow[];
  /** sha256 over key + approvalEntry of the rows an approval covers (needsApproval), ordered by key. */
  planHash: string;
}

export interface PeriodStatus {
  /** Null when every date and stored year is open and after the lock date. */
  cls: Extract<RepairClass, 'closed-year' | 'period-locked' | 'no-fiscal-year'> | null;
  /** Name of the first reference's fiscal year. */
  fiscalYear: string | null;
  yearClosed: boolean;
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** JSON with sorted object keys; Decimals and dates in their JSON form. Array order counts: sort lists first. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'bigint') return v.toString();
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => byCodeUnit(a, b)));
  });
}

/**
 * Fingerprint of a row. Class and action are part of it, so a row that was only reported in the
 * approved dry run (say `closed-year`) and is writable at the apply counts as changed.
 */
export function rowFingerprint(cls: RepairClass, action: string, facts: unknown): string {
  return sha256(canonicalJson([cls, action, facts]));
}

/** Rows an approval covers: the writable classes, and every row with choices. */
export function needsApproval(row: Pick<RepairPlanRow, 'cls' | 'choices'>): boolean {
  return row.cls === 'repair' || row.cls === 'irreversible' || (row.choices?.length ?? 0) > 0;
}

/** Decision of a row left blank. An irreversible row has none: it stays untouched until its own line decides it (question #14). */
export function defaultDecision(row: Pick<RepairPlanRow, 'cls' | 'choices'>): string {
  if (row.cls === 'irreversible') return '';
  return row.choices?.[0] ?? (row.cls === 'repair' ? 'apply' : '');
}

/**
 * What an approval binds a row to: a hash of its fingerprint, cause and choices, then ':' and the
 * decision it gets when left blank. The facts can stay equal while the choices change, and a new
 * default must not decide an approved row.
 */
export function approvalEntry(row: RepairPlanRow): string {
  return `${sha256(canonicalJson([row.fingerprint, row.cause ?? null, row.choices ?? []]))}:${defaultDecision(row)}`;
}

/** The default decision inside an approvalEntry. */
export const approvedDefault = (entry: string): string => entry.slice(entry.indexOf(':') + 1);

/** planHash of a key -> approvalEntry map (the manifest's `rows`). */
export function planHashOf(rows: Readonly<Record<string, string>>): string {
  return sha256(JSON.stringify(Object.entries(rows).sort(([a], [b]) => byCodeUnit(a, b))));
}

/** key -> approvalEntry of the rows an approval covers. */
export function approvalRows(plan: Pick<RepairPlan, 'rows'>): Record<string, string> {
  return Object.fromEntries(plan.rows.filter(needsApproval).map((r) => [r.key, approvalEntry(r)]));
}

/** Orders the rows by key and hashes them; refuses a key that repeats, is empty, or holds ':' or a space. */
export function buildRepairPlan(script: string, version: number, rows: readonly RepairPlanRow[]): RepairPlan {
  const sorted = [...rows].sort((a, b) => byCodeUnit(a.key, b.key));
  const bad = sorted.filter((r, i) => !/^[^:\s]+$/.test(r.key) || r.key === sorted[i - 1]?.key);
  if (bad.length > 0) throw new Error(`Repair plan keys repeat or hold ":" or a space: ${bad.map((r) => r.key).join(', ')}`);
  return { script, version, rows: sorted, planHash: planHashOf(approvalRows({ rows: sorted })) };
}

/** What to do about a row a period keeps from being written although it may hide, or be hidden by, an opposite error (oppositeErrors.ts). */
export const PERIOD_STEPS: Readonly<Partial<Record<RepairClass, string>>> = {
  'closed-year': 'no script writes in a closed year, and e11-correction-journals refuses a correction that widens a difference: while neither error is repaired they leave no difference, and to repair both the accountant has to reopen that year (and every closed year after it) first',
  'period-locked': 'nothing is written on or before the lock date: move it back first, then run again to decide',
  'no-fiscal-year': 'no fiscal year holds one of its dates: create it first, then run again to decide',
};

const DEFAULT_PLAN_TIMEOUT_MS = 300_000;

/** Runs a dry-run read: one snapshot (repeatable read) in a READ ONLY transaction, so nothing can be written. */
export function readPlanTx<T>(fn: (tx: Tx) => Promise<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
  const timeout = opts.timeoutMs ?? DEFAULT_PLAN_TIMEOUT_MS;
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(timeout)}, true)`;
      return fn(tx);
    },
    { timeout, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Each reference twice: the year holding its date, and its stored year (a row can carry another one). */
function bothYears(refs: readonly PeriodRef[]): PeriodRef[] {
  return refs.flatMap((r) => (r.fiscalYearId === undefined ? [r] : [{ date: r.date }, r]));
}

/**
 * Class a row falls in because of its period (plan §2.4), read without locks: closed when ANY year of
 * the references is closed, the stored one or the one holding the date. Pass the journal and every
 * ledger row the repair touches, those an undo would reactivate included.
 */
export async function periodStatusNoLock(tx: Tx, refs: readonly PeriodRef[]): Promise<PeriodStatus> {
  if (refs.length === 0) throw new Error('periodStatusNoLock: no dates to check');
  const storedIds = [...new Set(refs.flatMap((r) => (r.fiscalYearId === undefined ? [] : [r.fiscalYearId])))];
  const stored = new Map((await tx.fiscalYear.findMany({ where: { id: { in: storedIds } } })).map((fy) => [fy.id, fy]));
  const byDay = new Map<string, FiscalYear | null>();
  for (const { date } of refs) {
    const day = businessDay(date);
    if (!byDay.has(day)) byDay.set(day, await fiscalYearOn(tx, date));
  }
  const [lock] = await tx.$queryRaw<{ day: string | null }[]>`SELECT lock_date::text AS day FROM period_lock WHERE id = 1`;
  const lockDay = lock?.day ?? null;
  const years = [...byDay.values(), ...storedIds.map((id) => stored.get(id) ?? null)];
  const first = refs[0].fiscalYearId === undefined ? byDay.get(businessDay(refs[0].date)) : stored.get(refs[0].fiscalYearId);
  const yearClosed = years.some((fy) => fy?.isClosed);
  const cls = yearClosed ? 'closed-year'
    : years.includes(null) ? 'no-fiscal-year'
      : lockDay !== null && [...byDay.keys()].some((day) => day <= lockDay) ? 'period-locked' : null;
  return { cls, fiscalYear: first?.name ?? null, yearClosed };
}

/** The same question inside the apply, holding the share locks of assertPeriodsOpen; throws its coded errors. */
export function assertRepairPeriodsOpen(tx: Tx, refs: readonly PeriodRef[]): Promise<void> {
  return assertPeriodsOpen(tx, bothYears(refs), 'jurnal');
}
