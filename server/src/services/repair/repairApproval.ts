// Approval of a repair (plan step 11 §2.2, step 12 rule 23): approvalHash covers the plan and every decision.
// The apply recomputes it, and the repair_approvals row (repairPermit.ts) must name the same one.

import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { csvColumns, readCsv, sameInstance, type InstanceIdentity, type RepairManifest } from './repairManifest';
import {
  approvalEntry, approvedDefault, defaultDecision, needsApproval, planHashOf, type RepairPlan, type RepairPlanRow,
} from './repairPlan';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** Audit rows of a run (written by repairAudit.ts, PR-11.F1b): entityType, and entityId = run id. */
export const REPAIR_RUN_ENTITY = 'RepairRun';
export const REPAIR_RUN = 'REPAIR_RUN';
export const REPAIR_RUN_END = 'REPAIR_RUN_END';
export const REPAIR_UNDO = 'REPAIR_UNDO';

/** Characters of a hash shown on the console. */
export const APPROVED_HASH_LENGTH = 12;

/** One decided line of the decisions CSV: `decision` as in RepairPlanRow.choices, 'apply' or 'skip'. */
export interface RepairDecision {
  key: string;
  decision: string;
  /** Optional column `counter`: another counter account for the row. */
  counter: string;
}

/** A row that may be written, with the decision in force. */
export interface ApprovedRow {
  row: RepairPlanRow;
  decision: string;
  counter: string;
}

/** 'applied-before': by an earlier process of the resumed run. */
export type RowStatus = 'apply' | 'applied-before' | 'changed-since-plan' | 'not-in-plan' | 'skipped-by-decision';

export interface RowMatch {
  key: string;
  status: RowStatus;
  /** Null when the planned row is gone. */
  row: RepairPlanRow | null;
  /** The accountant's decision, or the default the row was approved with. */
  decision: string;
  counter: string;
}

/** A run found under an approvalHash. `ended`: it has an end or undo row, so it cannot be resumed. */
export interface ApprovedRun {
  runId: string;
  script: string | null;
  ended: boolean;
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** 'Counter: 6.38 ' -> 'counter:6.38'. Only the verb is lower-cased: the value may be a journal number. */
export function normalizeDecision(raw: string): string {
  const [verb, ...value] = raw.trim().split(':');
  return [verb.trim().toLowerCase(), ...(value.length > 0 ? [value.join(':').trim()] : [])].join(':');
}

/** Decided lines of the dry-run CSV the accountant filled in; blank lines are left out, and those with a key of `ownKeys` (RepairScript.ownLines). */
export function parseDecisionsCsv(text: string, ownKeys: readonly string[] = []): RepairDecision[] {
  const columns = csvColumns(text);
  if (!columns.includes('key') || !columns.includes('decision')) throw new Error('The decisions CSV needs the columns key and decision.');
  const decided = readCsv(text)
    .map((r) => ({ key: r.key.trim(), decision: normalizeDecision(r.decision), counter: (r.counter ?? '').trim() }))
    .filter((r) => (r.decision !== '' || r.counter !== '') && !ownKeys.includes(r.key));
  const keys = decided.map((r) => r.key);
  const repeated = keys.filter((k, i) => keys.indexOf(k) !== i);
  if (repeated.length > 0) throw new Error(`The decisions CSV decides a row twice: ${repeated.join(', ')}`);
  return decided;
}

/** Keys of all lines of the decisions CSV, the blank ones included. */
export const decisionKeys = (text: string): Set<string> => new Set(readCsv(text).map((r) => r.key.trim()));

/**
 * Hash of the approval: the plan and every decision, whatever the order of the lines. A plan that was run
 * before under the same decisions (it failed, or was undone and its rows are back) has the same rows
 * again: `attempt` counts those runs, so the new dry run gets a hash of its own to approve.
 */
export function approvalHashOf(planHash: string, decisions: readonly RepairDecision[], attempt = 0): string {
  const canonical = decisions.map((d) => [d.key, d.decision, d.counter]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(planHash + sha256(JSON.stringify(canonical)) + (attempt === 0 ? '' : `:${attempt}`));
}

/** A row that waits for the accountant: it has choices, or it cannot be undone. */
export const takesDecision = (row: RepairPlanRow): boolean => row.cls === 'irreversible' || (row.choices?.length ?? 0) > 0;

export function needsDecisions(plan: RepairPlan): boolean {
  return plan.rows.some(takesDecision);
}

function allowed(row: RepairPlanRow, decision: string): boolean {
  if (decision === '' || decision === 'skip') return true;
  if (!row.choices?.length) return decision === 'apply' && (row.cls === 'irreversible' || row.cls === 'repair');
  return row.choices.some((c) => (c.endsWith(':') ? decision.startsWith(c) && decision.length > c.length : c === decision));
}

/** Blank and 'skip' leave a row alone; every other decision goes to the script. */
export const isWriteDecision = (decision: string): boolean => decision !== '' && decision !== 'skip';

/**
 * Whether the row goes to the script under this decision, one it offers. For an irreversible row the
 * decision is always the accountant's own, because defaultDecision gives it none.
 */
export function mayWrite({ row, decision }: Pick<ApprovedRow, 'row' | 'decision'>): boolean {
  return needsApproval(row) && isWriteDecision(decision) && allowed(row, decision);
}

/** Decisions the plan does not offer. A decision for a key that left the plan is no problem: nothing is written for it. */
export function decisionProblems(plan: RepairPlan, decisions: readonly RepairDecision[]): string[] {
  const rows = new Map(plan.rows.map((r) => [r.key, r]));
  return decisions.flatMap((d) => {
    const row = rows.get(d.key);
    return !row || allowed(row, d.decision) ? [] : [`${d.key} (${row.cls}) does not take the decision "${d.decision}"`];
  });
}

/** What an approval of `--undo` or `--close` stands for: this run, and nothing else. */
export const wholeRunHash = (action: 'undo' | 'close', script: string, runId: string): string => sha256(JSON.stringify([action, script, runId]));

/** Everything in the manifest that stops an apply before any row is looked at; empty when it holds. */
export function approvalProblems(manifest: RepairManifest, run: {
  script: string; version: number; instance: InstanceIdentity; options: Record<string, string>;
  decisions: readonly RepairDecision[];
}): string[] {
  const hash = approvalHashOf(manifest.planHash, run.decisions, manifest.attempt);
  const sortedOptions = (o: Record<string, string>) => JSON.stringify(Object.entries(o).sort());
  const checks: [boolean, string][] = [
    [manifest.script !== run.script || manifest.version !== run.version,
      `the manifest is of ${manifest.script} version ${manifest.version}, this is ${run.script} version ${run.version}`],
    [sortedOptions(manifest.options) !== sortedOptions(run.options), 'the script options differ from those of the dry run'],
    [!sameInstance(manifest.instance, run.instance), 'the manifest was made on another database'],
    [planHashOf(manifest.rows) !== manifest.planHash, 'the rows of the manifest do not match its planHash'],
    [manifest.approvalHash === null, 'the plan has rows to decide: run the dry run again with --decisions'],
    [manifest.approvalHash !== null && manifest.approvalHash !== hash, 'the decisions differ from those of the dry run'],
  ];
  return checks.filter(([failed]) => failed).map(([, text]) => text);
}

/** The row under the fingerprint `entry` approves, its own or one of `approvedAs`; null when the approval is of another state. */
function asApproved(row: RepairPlanRow, entry: string): RepairPlanRow | null {
  const states = [row.fingerprint, ...(row.approvedAs ?? [])].map((fingerprint) => ({ ...row, fingerprint }));
  return states.find((r) => approvalEntry(r) === entry) ?? null;
}

/**
 * Compares the plan of this moment with the approved one, row by row. Rows the approval never covered
 * (reported only, then and now) are not listed. A planned row that is gone counts as changed, unless the run
 * itself wrote it before it was resumed (`applied`, loadAppliedKeys): what is left of it may stay in the plan.
 */
export function matchApproval(
  plan: RepairPlan, manifest: Pick<RepairManifest, 'rows'>, decisions: readonly RepairDecision[], applied: ReadonlySet<string> = new Set(),
): RowMatch[] {
  const given = new Map(decisions.map((d) => [d.key, d]));
  const current = new Map(plan.rows.map((r) => [r.key, r]));
  const statusOf = (key: string, row: RepairPlanRow | null, entry: string | null, decision: string): RowStatus => {
    if (entry === null) return 'not-in-plan';
    if (applied.has(key)) return 'applied-before';
    if (row === null || asApproved(row, entry) === null) return 'changed-since-plan';
    return mayWrite({ row, decision }) ? 'apply' : 'skipped-by-decision';
  };
  const keys = new Set([...plan.rows.filter(needsApproval).map((r) => r.key), ...Object.keys(manifest.rows)]);
  return [...keys].sort().map((key) => {
    const found = current.get(key) ?? null;
    const entry = Object.hasOwn(manifest.rows, key) ? manifest.rows[key] : null;
    const row = (found && entry !== null ? asApproved(found, entry) : null) ?? found;
    const byDefault = entry !== null ? approvedDefault(entry) : row ? defaultDecision(row) : '';
    const decision = given.get(key)?.decision || byDefault;
    return { key, status: statusOf(key, row, entry, decision), row, decision, counter: given.get(key)?.counter ?? '' };
  });
}

/** Runs already started under this hash, read from their REPAIR_RUN rows. */
export async function findApprovedRuns(db: Db, approvalHash: string): Promise<ApprovedRun[]> {
  return db.$queryRaw<ApprovedRun[]>`
    SELECT run.entity_id AS "runId", MIN(run.via_meta->>'script') AS script,
           EXISTS (SELECT 1 FROM audit_trail fin
                    WHERE fin.entity_type = ${REPAIR_RUN_ENTITY} AND fin.entity_id = run.entity_id
                      AND fin.action IN (${REPAIR_RUN_END}, ${REPAIR_UNDO})) AS ended
      FROM audit_trail run
     WHERE run.entity_type = ${REPAIR_RUN_ENTITY} AND run.action = ${REPAIR_RUN} AND run.via_meta->>'approvalHash' = ${approvalHash}
     GROUP BY run.entity_id
     ORDER BY MIN(run.created_at)`;
}

/** Runs of a script without an end, oldest first: one is active, or it stopped and waits for --resume, --undo or --close. */
export async function findUnfinishedRuns(db: Db, script: string): Promise<string[]> {
  const rows = await db.$queryRaw<{ runId: string }[]>`
    SELECT run.entity_id AS "runId"
      FROM audit_trail run
     WHERE run.entity_type = ${REPAIR_RUN_ENTITY} AND run.action = ${REPAIR_RUN} AND run.via_meta->>'script' = ${script}
       AND NOT EXISTS (SELECT 1 FROM audit_trail fin
                        WHERE fin.entity_type = ${REPAIR_RUN_ENTITY} AND fin.entity_id = run.entity_id
                          AND fin.action IN (${REPAIR_RUN_END}, ${REPAIR_UNDO}))
     ORDER BY run.created_at`;
  return rows.map((r) => r.runId);
}

/** The first attempt whose hash no run has used, for the manifest of a dry run. */
export async function nextAttempt(db: Db, planHash: string, decisions: readonly RepairDecision[]): Promise<number> {
  let attempt = 0;
  while ((await findApprovedRuns(db, approvalHashOf(planHash, decisions, attempt))).length > 0) attempt += 1;
  return attempt;
}

/** One approval, one run: refuses a used hash, unless `resumeRunId` is that run and it never ended. */
export function reuseProblem(runs: readonly ApprovedRun[], resumeRunId: string | null): string | null {
  if (resumeRunId === null) {
    return runs.length === 0 ? null : `this approval was already used by run ${runs[0].runId}; make a new dry run and ask for a new approval`;
  }
  if (runs.length !== 1 || runs[0].runId !== resumeRunId) return `run ${resumeRunId} was not started with this approval`;
  return runs[0].ended ? `run ${resumeRunId} has ended or was undone; it cannot be resumed` : null;
}
