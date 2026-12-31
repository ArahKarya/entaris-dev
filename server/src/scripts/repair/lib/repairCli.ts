// The one command line of the step-11 repair scripts (plan step 11 §2.2). Dry run by default. Every write needs an
// approval of a Super Admin (rule 23): `--request-approval` asks for it, `--approval <id>` uses it.

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { prisma } from '../../../lib/prisma';
import { BusinessError } from '../../../utils/errors';
import {
  APPROVED_HASH_LENGTH, approvalHashOf, approvalProblems, decisionKeys, decisionProblems, findApprovedRuns, findUnfinishedRuns, isWriteDecision,
  matchApproval, needsDecisions, nextAttempt, parseDecisionsCsv, reuseProblem, takesDecision, wholeRunHash, type ApprovedRow, type RepairDecision, type RowMatch,
} from '../../../services/repair/repairApproval';
import { registryEntry, type RepairRegistryEntry } from '../../../services/repair/registry';
import { endRun, loadAppliedKeys, startRun } from '../../../services/repair/repairAudit';
import {
  RepairBatchError, acquireRunLock, assertWriteFreeze, runBatchTx, withRepairBatch,
  type RepairRunContext, type RepairStep, type RowOutcome,
} from '../../../services/repair/repairBatch';
import { INVENTORY_VS_GL, worsens } from '../../../services/repair/repairImpact';
import { correctionRows, writeCorrectionsCsv, type CorrectionCsvRow } from '../../../services/repair/repairCorrections';
import {
  buildManifest, databaseTarget, parseManifest, readCsv, readInstance, widenedDifferences, writeEffectiveCsv, writePlanCsv, type EffectiveLine,
  type EffectiveRow, type InstanceIdentity, type RepairManifest, type RowMark,
} from '../../../services/repair/repairManifest';
import {
  approvalRows, approvedStateOf, buildRepairPlan, defaultDecision, needsApproval, readPlanTx,
  type ApprovedImpact, type ImpactRow, type RepairPlan, type RepairPlanRow, type Tx,
} from '../../../services/repair/repairPlan';
import { checkRepairApproval, permitOfRun, requireRepairApproval, type RepairPermitInput } from '../../../services/repair/repairPermit';
import { loadRepairDecisions } from '../../../services/repair/repairDecisions';
import { closeRun, undoRun, type UndoHandlers } from '../../../services/repair/repairUndo';
import { findOperator, requestApproval, requestOfPlan, requestOfRun } from './approvalRequest';
import { impactId, standingApprovals, widenedBy, type PlanWidening, type WidenedDifference } from '../../../services/repair/repairWidening';

export interface RepairArgs {
  mode: 'dry-run' | 'apply' | 'undo' | 'close';
  out: string | null;
  decisions: string | null;
  approvedPlan: string | null;
  /** Ask a Super Admin to approve this dry run, --undo or --close instead of doing it. */
  requestApproval: boolean;
  /** The approved request (repair_approvals.id) that the write uses. */
  approvalId: string | null;
  operatorUser: string | null;
  undoRunId: string | null;
  /** Run without an end that is ended as it is. */
  closeRunId: string | null;
  resumeRunId: string | null;
  batchSize: number;
  timeoutMs: number;
  allowActiveSessions: boolean;
  /** The script's own flags by name without '--'; 'yes' for a switch. */
  options: Record<string, string>;
}

export interface PlanInput {
  now: Date;
  options: Readonly<Record<string, string>>;
  /** On a resume: rows approved as widening a difference, to be judged as approved although the rows already written moved it (standingApprovals). */
  approved?: ReadonlyMap<string, ApprovedImpact>;
}

export interface RepairScript {
  /** File name without extension; segments of a sourceKey, so [a-z0-9-] only. */
  name: string;
  /** Raise when the plan or the apply changes meaning: older manifests are then refused. */
  version: number;
  /** Value flags of this script only, e.g. ['phase']; the apply must repeat those of the dry run. */
  flags?: readonly string[];
  /** Flags of this script without a value, e.g. ['prune']. */
  switches?: readonly string[];
  /**
   * Keys of lines the accountant adds to the decisions file and the script reads through its own `flag`, their
   * decision included. They decide no plan row, so both flags must be given the same file.
   */
  ownLines?: { flag: string; keys: readonly string[] };
  plan(tx: Tx, input: PlanInput): Promise<RepairPlanRow[]>;
  /** Why nothing may be applied yet, e.g. an earlier script is not finished. A dry run names them, an apply is refused before its run starts, or resumed. */
  blockers?(tx: Tx, input: PlanInput & { resumeRunId?: string | null }): Promise<string[]>;
  /** Journal lines the row would post under its decision, for the effective CSV. */
  preview?(tx: Tx, item: ApprovedRow, input: PlanInput): Promise<EffectiveLine[]>;
  /**
   * Impact of the row under its decision, for the effective CSV; [] when the decision writes nothing
   * ('leave'). Needed when a row with `impact` offers more than one decision besides 'skip'.
   */
  impact?(tx: Tx, item: ApprovedRow, input: PlanInput): Promise<ImpactRow[]>;
  /**
   * Instead of `impact`, for a script whose rows move each other's differences: key -> impact of every
   * row to write, in the order the apply writes them. Throws when the apply would leave one of them alone.
   */
  impactTogether?(tx: Tx, items: readonly ApprovedRow[], input: PlanInput): Promise<ReadonlyMap<string, readonly ImpactRow[]>>;
  step: RepairStep;
  /** How each undo kind the step records is taken back (repairUndo.ts); without it --undo is refused. */
  undo?: UndoHandlers;
}

/** Audit of a run: startRun and endRun of repairAudit.ts, or the stand-in of a test. */
export interface RepairRunAudit {
  /** Own transaction, before the first batch; `claim` uses the approval up in it. A resume calls it again with the runId that already has its REPAIR_RUN row. */
  startRun(ctx: RepairRunContext, plan: RepairPlan, matches: readonly RowMatch[], claim?: (tx: Tx) => Promise<unknown>): Promise<void>;
  endRun(ctx: RepairRunContext, status: 'completed' | 'failed', outcomes: readonly RowOutcome[]): Promise<void>;
}

export interface RepairCliDeps {
  audit?: RepairRunAudit;
  /** Entry of a script outside REPAIR_REGISTRY (a test's own). */
  registry?: readonly RepairRegistryEntry[];
  now?: () => Date;
  log?: (line: string) => void;
}

const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 500;
const DEFAULT_TIMEOUT_S = 300;
const VALUE_FLAGS = [
  'out', 'decisions', 'approved-plan', 'approval', 'operator-user', 'undo', 'close', 'resume', 'batch-size', 'timeout',
] as const;
const SWITCHES = ['apply', 'request-approval', 'allow-active-sessions'];
/** What every write needs (question #1); there is no switch that skips it. */
const APPLY_NEEDS = ['approved-plan', 'approval', 'operator-user'];
/** All that --undo and --close take: they act on the whole run. */
const WHOLE_RUN_NEEDS = ['approval', 'operator-user'];
const REQUEST_NEEDS = ['operator-user'];
const WRITE_ONLY = ['approved-plan', 'approval', 'resume'];

function refuse(problems: readonly string[]): void {
  if (problems.length > 0) throw new Error(`Refused: ${problems.join('; ')}`);
}

/** Splits argv into flag -> value ('yes' for a switch), with every problem found on the way. */
function readFlags(argv: readonly string[], valueFlags: readonly string[], switches: readonly string[]): { given: Map<string, string>; problems: string[] } {
  const given = new Map<string, string>();
  const problems: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : '';
    const takesValue = valueFlags.includes(name);
    if (!takesValue && !switches.includes(name)) problems.push(`unknown argument ${argv[i]}`);
    if (given.has(name)) problems.push(`--${name} is given twice`);
    const value = takesValue ? argv[i + 1]?.trim() ?? '' : 'yes';
    if (takesValue && (value === '' || value.startsWith('--'))) problems.push(`--${name} needs a value`);
    else if (takesValue) i += 1;
    given.set(name, value);
  }
  return { given, problems };
}

function wholeNumber(text: string | undefined, fallback: number, max: number): number | null {
  if (text === undefined) return fallback;
  return /^[1-9]\d*$/.test(text) && Number(text) <= max ? Number(text) : null;
}

/** Reads the command line; refuses with every problem at once. */
export function parseRepairArgs(argv: readonly string[], own: Pick<RepairScript, 'flags' | 'switches'> = {}): RepairArgs {
  const { flags = [], switches = [] } = own;
  const { given, problems } = readFlags(argv, [...VALUE_FLAGS, ...flags], [...SWITCHES, ...switches]);
  const get = (name: (typeof VALUE_FLAGS)[number]): string | null => given.get(name) ?? null;
  const modes = (['undo', 'close', 'apply'] as const).filter((m) => given.has(m));
  const mode = modes.at(0) ?? 'dry-run';
  const missing = (needs: readonly string[]) => needs.filter((n) => !given.has(n)).map((n) => `--${mode} needs --${n}`);
  const batchSize = wholeNumber(given.get('batch-size'), DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE);
  const timeoutS = wholeNumber(given.get('timeout'), DEFAULT_TIMEOUT_S, 86_400);
  const requestApproval = given.has('request-approval');
  if (modes.length > 1) problems.push(`use either ${modes.map((m) => `--${m}`).join(' or ')}`);
  if (mode === 'apply') problems.push(...missing(APPLY_NEEDS));
  if (mode === 'apply' && requestApproval) problems.push('--request-approval goes with a dry run, --undo or --close, not with --apply');
  if (mode === 'undo' || mode === 'close') {
    const known = [...VALUE_FLAGS, ...SWITCHES, ...flags, ...switches].filter((n) => given.has(n));
    const takes = requestApproval ? [...REQUEST_NEEDS, 'request-approval'] : WHOLE_RUN_NEEDS;
    const ignored = known.filter((n) => !takes.includes(n) && !modes.some((m) => m === n));
    problems.push(...missing(requestApproval ? REQUEST_NEEDS : WHOLE_RUN_NEEDS), ...ignored.map((n) => `--${n} does not go with --${mode}, which takes the whole run`));
  }
  if (mode === 'dry-run') problems.push(...WRITE_ONLY.filter((n) => given.has(n)).map((n) => `--${n} only goes with --apply`));
  if (mode === 'dry-run' && requestApproval && !given.has('operator-user')) problems.push('--request-approval needs --operator-user');
  if (batchSize === null) problems.push(`--batch-size is a whole number up to ${MAX_BATCH_SIZE}`);
  if (timeoutS === null) problems.push('--timeout is a whole number of seconds');
  refuse(problems);
  return {
    mode, requestApproval, out: get('out'), decisions: get('decisions'), approvedPlan: get('approved-plan'), approvalId: get('approval'),
    operatorUser: get('operator-user'), undoRunId: get('undo'), closeRunId: get('close'),
    resumeRunId: get('resume'), batchSize: batchSize ?? DEFAULT_BATCH_SIZE, timeoutMs: (timeoutS ?? DEFAULT_TIMEOUT_S) * 1000, allowActiveSessions: given.has('allow-active-sessions'),
    options: Object.fromEntries([...given].filter(([name]) => flags.includes(name) || switches.includes(name))),
  };
}

/** Unique to this process; every connection opened after it is set carries it (assertWriteFreeze). */
const APPLICATION_NAME = `repair-${randomUUID()}`;

interface Session {
  script: RepairScript;
  args: RepairArgs;
  now: Date;
  log: (line: string) => void;
  decisions: RepairDecision[];
  /** Keys of every line of the decisions file, blank ones included; null without --decisions. */
  listed: ReadonlySet<string> | null;
}

const fileOf = (out: string, suffix: string): string => `${out.replace(/\.csv$/i, '')}.${suffix}`;
const outOf = ({ script, args, now }: Session): string => args.out ?? `${script.name}-${now.toISOString().replace(/[:.]/g, '-')}.csv`;

const inputOf = ({ now, args }: Session): PlanInput => ({ now, options: args.options });

async function planNow(tx: Tx, script: RepairScript, input: PlanInput): Promise<RepairPlan> {
  return buildRepairPlan(script.name, script.version, await script.plan(tx, input));
}

/**
 * The plan an apply compares with the approved one. A resumed run (`applied`: what it wrote before the
 * interruption) moved the differences the other rows were approved on, so those are judged as approved.
 */
export async function planToApply(tx: Tx, script: RepairScript, input: PlanInput, { widening }: Pick<RepairManifest, 'widening'>, applied: ReadonlySet<string>): Promise<RepairPlan> {
  const rows = await script.plan(tx, input);
  const approved = standingApprovals(widening, applied, rows);
  return buildRepairPlan(script.name, script.version, approved.size > 0 ? await script.plan(tx, { ...input, approved }) : rows);
}

function logClasses(s: Session, plan: RepairPlan): void {
  const classes = [...new Set(plan.rows.map((r) => r.cls))].sort();
  s.log(`Rows: ${classes.map((c) => `${c} ${plan.rows.filter((r) => r.cls === c).length}`).join(', ') || 'none'}`);
}

const approvedOf = (matches: readonly RowMatch[]): ApprovedRow[] =>
  matches.flatMap((m) => (m.status === 'apply' && m.row ? [{ row: m.row, decision: m.decision, counter: m.counter }] : []));

/** Rows this script leaves to someone: the classes it never writes, unless a choice covers them. */
const leavesRows = (plan: RepairPlan): boolean => plan.rows.some((r) => !needsApproval(r));

/** What the approved row leads to under its decision, for the effective CSV. */
async function effectOf(tx: Tx, script: RepairScript, item: ApprovedRow, input: PlanInput, together?: readonly ImpactRow[]): Promise<EffectiveRow> {
  const ambiguous = (item.row.choices ?? []).filter((c) => c !== 'skip').length > 1;
  if (item.row.impact?.length && ambiguous && !script.impact && !together) {
    throw new Error(`${script.name} does not say what "${item.decision}" does to the differences of ${item.row.key}`);
  }
  return { item, lines: (await script.preview?.(tx, item, input)) ?? [], impact: together ?? await script.impact?.(tx, item, input) };
}

export interface DryRunReading {
  plan: RepairPlan;
  matches: RowMatch[];
  /** The approved rows with their journal lines and impact, for the effective CSV. */
  effective: EffectiveRow[];
  corrections: CorrectionCsvRow[];
  instance: InstanceIdentity;
  attempt: number;
  /** Runs of the script without an end. */
  unfinished: string[];
  /** RepairScript.blockers. */
  blockers: string[];
}

/**
 * Everything a dry run reads, in the caller's READ ONLY transaction: the plan, then what the script does
 * under the given decisions. The test helper repairRun.ts calls it too, so a preview that locks a row
 * fails in the tests of its script.
 */
export async function readDryRun(tx: Tx, script: RepairScript, input: PlanInput, decisions: readonly RepairDecision[]): Promise<DryRunReading> {
  const plan = await planNow(tx, script, input);
  // Only here: at the apply the hash binds the decisions, and a row whose choices differ counts as changed (approvalEntry).
  refuse(decisionProblems(plan, decisions));
  const matches = matchApproval(plan, { rows: approvalRows(plan) }, decisions);
  const approved = approvedOf(matches);
  const together = approved.length > 0 ? await script.impactTogether?.(tx, approved, input) : undefined;
  const effective: EffectiveRow[] = [];
  for (const item of approved) effective.push(await effectOf(tx, script, item, input, together?.get(item.row.key)));
  return {
    plan, matches, effective, corrections: await correctionRows(tx, script.name, plan.rows), instance: await readInstance(tx),
    attempt: await nextAttempt(tx, plan.planHash, decisions), unfinished: await findUnfinishedRuns(tx, script.name),
    blockers: (await script.blockers?.(tx, input)) ?? [],
  };
}

function logUnfinished(s: Session, runs: readonly string[]): void {
  if (runs.length > 0) s.log(`Run(s) of ${s.script.name} without an end; finish with --resume, --undo or --close: ${runs.join(', ')}`);
}

/** Names the rows that wait for the accountant and got no decision of their own. */
function logDefaults(s: Session, plan: RepairPlan): void {
  const decided = new Set(s.decisions.filter((d) => d.decision !== '').map((d) => d.key));
  const open = plan.rows.filter((r) => takesDecision(r) && !decided.has(r.key));
  const report = (what: string, rows: readonly RepairPlanRow[]): void => {
    if (rows.length > 0) s.log(`${what}, default taken (${rows.length}): ${rows.map((r) => `${r.key}=${defaultDecision(r) || 'not written'}`).join(', ')}`);
  };
  report('Rows without a line in the decisions file', open.filter((r) => !s.listed?.has(r.key)));
  report('Rows left blank in the decisions file', open.filter((r) => s.listed?.has(r.key)));
}

/** What closes a wider difference: the opposite error, where a row was shown to widen it because of one, and the inventory scripts for stock. */
function closedBy({ role, scope, key, keys }: WidenedDifference, rows: readonly RepairPlanRow[]): string {
  if (role === INVENTORY_VS_GL) {
    return 'The opposite error of the party does not close it: correct the item values with e11-inventory-value-correction where they are wrong, and the rest with e11-inventory-gl-align';
  }
  const widens = (r: RepairPlanRow): boolean => approvedStateOf(r).impact.some((i) => impactId(i) === impactId({ scope, role, key }) && worsens([i]));
  const opposite = rows.filter((r) => keys.includes(r.key) && r.detail.opposite_rows && widens(r)).map((r) => `${r.key}: ${r.detail.opposite_rows}`);
  return `It stays until the opposite error is repaired as well${opposite.length > 0 ? ` (${opposite.join('; ')})` : ''}`;
}

/** Names each difference the rows leave wider together, as when only one of two opposite errors is taken or written. */
function logWidened(s: Session, when: string, rows: readonly RepairPlanRow[], widened: readonly WidenedDifference[]): void {
  for (const w of widened) {
    const unwritten = w.unwritten.length > 0 ? ` Approved for the same difference and not written: ${w.unwritten.join(', ')}; make a new dry run for what is left.` : '';
    s.log(`WIDER DIFFERENCE ${when}: ${w.role} ${w.label} ${w.before.toFixed(2)} -> ${w.after.toFixed(2)} by ${w.keys.join(', ')}. ${closedBy(w, rows)}.${unwritten}`);
  }
}

/** Rows the decisions skip; the apply records each skip (startRun), so a later script sees the row decided. */
const skippedOf = (matches: readonly RowMatch[]): RowMatch[] => matches.filter((m) => m.row && m.status === 'skipped-by-decision' && m.decision !== '');

/** Skips not on record with the same decision yet. */
async function newSkips(script: string, skipped: readonly RowMatch[]): Promise<RowMatch[]> {
  if (skipped.length === 0) return [];
  const recorded = await readPlanTx((tx) => loadRepairDecisions(tx, script, { unfinished: 'ignore' }));
  return skipped.filter((m) => recorded.get(m.key)?.decision !== m.decision);
}

/**
 * Stores the request to approve this dry run; nothing else is written. A list of only skips is approved like
 * any other (owner decision 22): its run records the decisions that the scripts after it wait for.
 */
async function requestPlanApproval(s: Session, { plan, matches, effective }: DryRunReading, approvalHash: string | null): Promise<void> {
  if (approvalHash === null) return refuse(['the plan has rows to decide: decide them and ask for the approval with --decisions']);
  const skipped = skippedOf(matches);
  if (approvedOf(matches).length === 0) {
    if (skipped.length === 0) return refuse(['no row would be written, so there is nothing to approve']);
    if ((await newSkips(s.script.name, skipped)).length === 0) return refuse(['no row would be written and every skip is recorded already, so there is nothing to approve']);
  }
  await requestApproval(s.args.operatorUser ?? '', requestOfPlan({ plan, approvalHash, skipped, effective }), s);
}

async function dryRun(s: Session): Promise<number> {
  const out = outOf(s);
  const found = await readPlanTx((tx) => readDryRun(tx, s.script, inputOf(s), s.decisions), { timeoutMs: s.args.timeoutMs });
  if (s.listed?.size === 0 && needsDecisions(found.plan)) refuse(['the decisions CSV has no line, and the plan has rows to decide']);

  const { plan, attempt, instance } = found;
  const decided = s.listed !== null || !needsDecisions(plan);
  const approvalHash = decided ? approvalHashOf(plan.planHash, s.decisions, attempt) : null;
  writePlanCsv(out, plan, new Map(found.matches.map((m) => [m.key, { decision: m.decision }])));
  if (found.corrections.length > 0) writeCorrectionsCsv(fileOf(out, 'corrections.csv'), found.corrections);
  if (decided) writeEffectiveCsv(fileOf(out, 'effective.csv'), found.effective);
  const manifest = buildManifest(plan, { instance, options: s.args.options, approvalHash, attempt, operator: s.args.operatorUser, now: s.now, effective: found.effective });
  // Last: a manifest means the other files are complete.
  writeFileSync(fileOf(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });

  logClasses(s, plan);
  logUnfinished(s, found.unfinished);
  if (found.blockers.length > 0) s.log(`An apply would be refused: ${found.blockers.join('; ')}`);
  const gone = s.decisions.filter((d) => !plan.rows.some((r) => r.key === d.key));
  if (gone.length > 0) s.log(`Decisions for rows no longer in the plan: ${gone.map((d) => d.key).join(', ')}`);
  if (s.listed !== null) logDefaults(s, plan);
  if (decided) logWidened(s, 'under these decisions', plan.rows, widenedDifferences(found.effective));
  s.log(`Files: ${out}, ${fileOf(out, 'manifest.json')}${decided ? `, ${fileOf(out, 'effective.csv')}` : ''}${found.corrections.length > 0 ? `, ${fileOf(out, 'corrections.csv')}` : ''}`);
  s.log(approvalHash
    ? `approvalHash: ${approvalHash.slice(0, APPROVED_HASH_LENGTH)}`
    : 'Rows wait for a decision: fill the decision column and run again with --decisions <csv>.');
  if (s.args.requestApproval) await requestPlanApproval(s, found, approvalHash);
  else s.log('Dry run: nothing written to the database.');
  return leavesRows(plan) || found.matches.some((m) => m.status !== 'apply') ? 1 : 0;
}

/** Matches with what the batches found: a row that changed after the plan was read again counts as changed too. */
function settled(matches: readonly RowMatch[], outcomes: readonly RowOutcome[]): RowMatch[] {
  const changed = new Set(outcomes.filter((o) => o.status === 'changed-since-plan').map((o) => o.key));
  return matches.map((m) => (changed.has(m.key) ? { ...m, status: 'changed-since-plan' } : m));
}

/** `gone`: rows that left the plan of a resumed run, most of them repaired before the interruption. */
function exitCodeOf(plan: RepairPlan, matches: readonly RowMatch[], gone: readonly RowMatch[]): number {
  const written = (m: RowMatch): boolean => m.status === 'apply' || m.status === 'applied-before';
  const approved = matches.filter((m) => written(m) || (m.status === 'changed-since-plan' && isWriteDecision(m.decision)));
  if (gone.length === 0 && approved.length > 0 && !approved.some(written)) return 3;
  return leavesRows(plan) || !matches.every(written) ? 1 : 0;
}

function logLeftAlone(s: Session, matches: readonly RowMatch[], gone: readonly RowMatch[]): void {
  const report = (what: string, rows: readonly RowMatch[]): void => {
    if (rows.length > 0) s.log(`${what} (${rows.length}): ${rows.map((m) => m.key).join(', ')}`);
  };
  report('Written by this run before the interruption', matches.filter((m) => m.status === 'applied-before'));
  report('Changed since the plan, not written', matches.filter((m) => m.status === 'changed-since-plan'));
  report('Not in the approved plan, not written', matches.filter((m) => m.status === 'not-in-plan'));
  report('No longer in the plan, repaired before the interruption or changed since', gone);
}

/** Last columns of the result CSV per approved, new or gone row. */
function resultMarks(ctx: RepairRunContext, matches: readonly RowMatch[], gone: readonly RowMatch[], outcomes: readonly RowOutcome[]): Map<string, RowMark> {
  const applied = new Set(outcomes.filter((o) => o.status === 'applied').map((o) => o.key));
  const cell = (m: RowMatch): string => (applied.has(m.key) || m.status === 'applied-before' ? 'yes' : m.status === 'apply' ? 'no' : m.status);
  const mark = (m: RowMatch, text: string): [string, RowMark] =>
    [m.key, { decision: m.decision, applied: text, runId: ctx.runId, approvedBy: ctx.approvedBy }];
  return new Map([...settled(matches, outcomes).map((m) => mark(m, cell(m))), ...gone.map((m) => mark(m, 'left-the-plan'))]);
}

/** Writes the result CSV (before and after), the run's audit rows and the approved rows. */
async function runApproved(
  s: Session, audit: RepairRunAudit, ctx: RepairRunContext, plan: RepairPlan, all: readonly RowMatch[], { effects }: PlanWidening,
  claim: (tx: Tx) => Promise<unknown>,
): Promise<number> {
  const resumed = s.args.resumeRunId !== null;
  // A script may go on listing a row it settled, as `handled-elsewhere` ('already-posted').
  const gone = resumed ? all.filter((m) => m.status !== 'applied-before' && (m.row === null || m.row.cls === 'handled-elsewhere')) : [];
  const matches = all.filter((m) => !gone.includes(m));
  const rows = approvedOf(matches);
  const out = outOf(s);
  writePlanCsv(out, plan, resultMarks(ctx, matches, gone, []));
  logClasses(s, plan);
  const expected = exitCodeOf(plan, matches, gone);
  // A resumed run goes on even with nothing left to write: only REPAIR_RUN_END makes it count as finished.
  if (!resumed && rows.length === 0 && (expected === 3 || !matches.some((m) => m.status === 'skipped-by-decision'))) {
    logLeftAlone(s, matches, gone);
    s.log('No approved row is left to write.');
    return expected;
  }
  if (rows.some((r) => r.row.cls === 'irreversible')) await runBatchTx((tx) => assertWriteFreeze(tx, ctx));
  await audit.startRun(ctx, plan, matches, claim);
  s.log(`Run ${ctx.runId}: ${rows.length} row(s), approved by ${ctx.approvedBy} (${ctx.approvalRef})`);
  let outcomes: readonly RowOutcome[] = [];
  let failure: unknown = null;
  try {
    outcomes = await withRepairBatch(ctx, rows, s.script.step);
  } catch (e) {
    failure = e;
    if (e instanceof RepairBatchError) outcomes = e.outcomes;
  }
  const final = settled(matches, outcomes);
  s.log(`${failure ? 'Stopped' : 'Done'}: ${outcomes.filter((o) => o.status === 'applied').length} row(s) applied. Result: ${out}`);
  logLeftAlone(s, final, gone);
  const written = [...final.filter((m) => m.status === 'applied-before'), ...outcomes.filter((o) => o.status === 'applied')].map((r) => r.key);
  if (written.length > 0) logWidened(s, 'left by this run', plan.rows, widenedBy(effects, new Set(written)));
  let fileError: unknown = null;
  try {
    writePlanCsv(out, plan, resultMarks(ctx, matches, gone, outcomes), true);
  } catch (e) {
    fileError = e; // Thrown after endRun: the rows are committed, and a full disk must not leave the run without its end.
  }
  await audit.endRun(ctx, failure ? 'failed' : 'completed', outcomes);
  if (failure) throw failure;
  if (fileError) throw new Error(`Run ${ctx.runId} ended, but its result file could not be written: ${String(fileError)}`, { cause: fileError });
  return exitCodeOf(plan, final, gone);
}

async function apply(s: Session, audit: RepairRunAudit): Promise<number> {
  const { args, script } = s;
  // parseRepairArgs guarantees these for --apply.
  const manifest = parseManifest(readFileSync(args.approvedPlan ?? '', 'utf8'));
  const instance = await readPlanTx((tx) => readInstance(tx));
  refuse(approvalProblems(manifest, { script: script.name, version: script.version, instance, options: args.options, decisions: s.decisions }));
  const operatorId = await findOperator(args.operatorUser ?? '');

  const lock = await acquireRunLock(script.name);
  if (!lock) throw new Error(`Another run of ${script.name} is active`);
  try {
    const approvalHash = approvalHashOf(manifest.planHash, s.decisions, manifest.attempt);
    const runId = args.resumeRunId ?? randomUUID();
    const permitInput: RepairPermitInput & { runId: string } = {
      script: script.name, action: 'run', planHash: manifest.planHash, approvalHash, approvalId: args.approvalId ?? '', runId, now: s.now,
    };
    const permit = args.resumeRunId === null ? await checkRepairApproval(prisma, permitInput) : await permitOfRun(prisma, permitInput);
    const reuse = reuseProblem(await findApprovedRuns(prisma, approvalHash), args.resumeRunId);
    if (reuse) refuse([reuse]);
    logUnfinished(s, (await findUnfinishedRuns(prisma, script.name)).filter((id) => id !== args.resumeRunId));
    refuse(await readPlanTx(async (tx) => (await script.blockers?.(tx, { ...inputOf(s), resumeRunId: args.resumeRunId })) ?? [], { timeoutMs: args.timeoutMs }));
    const applied = await loadAppliedKeys(prisma, args.resumeRunId);
    const plan = await readPlanTx((tx) => planToApply(tx, script, inputOf(s), manifest, applied), { timeoutMs: args.timeoutMs });
    const ctx: RepairRunContext = {
      script: script.name, version: script.version, runId, planHash: manifest.planHash, approvalHash,
      approvedBy: permit.approvedBy, approvalRef: permit.memoNumber, operatorId, applicationName: APPLICATION_NAME, allowActiveSessions: args.allowActiveSessions,
      batchSize: args.batchSize, now: s.now, lock, transaction: runBatchTx,
    };
    return await runApproved(s, audit, ctx, plan, matchApproval(plan, manifest, s.decisions, applied), manifest.widening, (tx) => requireRepairApproval(tx, permitInput));
  } finally {
    await lock.release();
  }
}

/** Takes a run back (exit 1 when irreversible rows stay repaired), or ends one that stopped, as it is. */
async function undoOrClose(s: Session, blockedBy: readonly string[]): Promise<number> {
  const { args, script } = s;
  if (args.mode === 'undo' && !script.undo) throw new Error(`${script.name} has no undo`);
  const action = args.mode === 'close' ? 'close' : 'undo';
  const targetRunId = (action === 'close' ? args.closeRunId : args.undoRunId) ?? '';
  if (args.requestApproval) {
    await requestApproval(args.operatorUser ?? '', await requestOfRun(script.name, action, targetRunId), s);
    return 0;
  }
  const operatorId = await findOperator(args.operatorUser ?? '');
  const lock = await acquireRunLock(script.name);
  if (!lock) throw new Error(`Another run of ${script.name} is active`);
  try {
    const permitInput: RepairPermitInput = {
      script: script.name, action, planHash: wholeRunHash(action, script.name, targetRunId), approvalId: args.approvalId ?? '', now: s.now,
    };
    const permit = await checkRepairApproval(prisma, permitInput);
    const request = {
      script: script.name, approvedBy: permit.approvedBy, approvalRef: permit.memoNumber, operatorId, now: s.now, lock,
      // The approval is used in the one transaction of the undo or the close.
      transaction: <T>(fn: (tx: Tx) => Promise<T>) => runBatchTx(async (tx) => { await requireRepairApproval(tx, permitInput); return fn(tx); }),
    };
    if (args.mode === 'close') {
      const applied = await closeRun(targetRunId, request);
      s.log(`Run ${targetRunId} closed as interrupted: ${applied} row(s) stay as the run left them, and its decisions count from now on.`);
      return 0;
    }
    const { undone, left, kept } = await undoRun(targetRunId, script.undo ?? {}, { ...request, blockedBy });
    s.log(`Run ${targetRunId} undone: ${undone.length} change(s) taken back. Repairing its rows again needs a new dry run and a new approval.`);
    if (kept.length > 0) s.log(`Not taken back (${kept.length}): ${kept.join('; ')}`);
    if (left.length > 0) s.log(`Irreversible, still repaired (${left.length}): ${left.join(', ')}`);
    return left.length > 0 ? 1 : 0;
  } finally {
    await lock.release();
  }
}

async function runMode(session: Session, deps: RepairCliDeps): Promise<number> {
  const { script, args } = session;
  if (args.mode === 'dry-run') return dryRun(session);
  const entry = registryEntry(script.name, deps.registry);
  if (!entry) throw new Error(`${script.name} is not in services/repair/registry.ts; --${args.mode} is refused`);
  return args.mode === 'apply' ? apply(session, deps.audit ?? { startRun, endRun }) : undoOrClose(session, entry.undoBlockedBy);
}

/** Exit code: 0 done, 1 done with rows left for review or skipped, 2 error, 3 every row approved for writing changed since the plan. */
export async function runRepairCli(script: RepairScript, argv: readonly string[], deps: RepairCliDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  try {
    const args = parseRepairArgs(argv, script);
    process.env.PGAPPNAME = APPLICATION_NAME;
    const target = databaseTarget();
    log(`${script.name} ${args.mode} on database ${target.database} at ${target.host}:${target.port}`);
    const file = args.decisions === null ? null : readFileSync(args.decisions, 'utf8');
    const session: Session = {
      script, args, now: (deps.now ?? (() => new Date()))(), log,
      decisions: file === null ? [] : readDecisions(script, file, args.options), listed: file === null ? null : decisionKeys(file),
    };
    const code = await runMode(session, deps);
    if (code === 1) log('Exit code 1: done, with rows skipped or left for review (see the CSV); not an error.');
    return code;
  } catch (e) {
    const code = e instanceof BusinessError && e.code ? ` (${e.code})` : '';
    log(`Error: ${e instanceof Error ? e.message : String(e)}${code}`);
    return 2;
  }
}

/** The decisions of the file; lines the script reads itself must not be decided in a file it does not read. */
export function readDecisions({ ownLines }: Pick<RepairScript, 'ownLines'>, text: string, options: Readonly<Record<string, string>>): RepairDecision[] {
  const all = ownLines ? new Set(readCsv(text).filter((r) => ownLines.keys.includes(r.key?.trim()) && r.decision?.trim()).map((r) => r.key.trim())) : new Set<string>();
  if (ownLines && all.size > 0 && (!options[ownLines.flag] || readFileSync(options[ownLines.flag], 'utf8') !== text)) {
    refuse([`the decision of the ${[...all].join(', ')} lines counts in the file of --${ownLines.flag}: give the same file to --decisions and --${ownLines.flag}`]);
  }
  return parseDecisionsCsv(text, ownLines?.keys);
}

/** Entry point of a script file: `if (require.main === module) void repairMain(script)`. */
export async function repairMain(script: RepairScript, deps?: RepairCliDeps): Promise<void> {
  process.exitCode = await runRepairCli(script, process.argv.slice(2), deps);
  await prisma.$disconnect();
}
