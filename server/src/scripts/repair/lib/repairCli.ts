// The one command line of the step-11 repair scripts (plan step 11 §2.2). Dry run by default.

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { prisma } from '../../../lib/prisma';
import { can } from '../../../services/permissionService';
import {
  APPROVED_HASH_LENGTH, approvalHashOf, approvalProblems, decisionProblems, findApprovedRuns, matchApproval, needsDecisions,
  nextAttempt, parseDecisionsCsv, reuseProblem, type ApprovedRow, type RepairDecision, type RowMatch,
} from '../../../services/repair/repairApproval';
import {
  RepairBatchError, acquireRunLock, assertWriteFreeze, runBatchTx, withRepairBatch,
  type RepairRunContext, type RepairStep, type RowOutcome,
} from '../../../services/repair/repairBatch';
import { correctionRows, writeCorrectionsCsv } from '../../../services/repair/repairCorrections';
import {
  buildManifest, databaseTarget, parseManifest, readInstance, writeEffectiveCsv, writePlanCsv, type EffectiveLine,
} from '../../../services/repair/repairManifest';
import {
  approvalRows, buildRepairPlan, needsApproval, readPlanTx, type RepairPlan, type RepairPlanRow, type Tx,
} from '../../../services/repair/repairPlan';

export interface RepairArgs {
  mode: 'dry-run' | 'apply' | 'undo';
  out: string | null;
  decisions: string | null;
  approvedPlan: string | null;
  approvedHash: string | null;
  approvedBy: string | null;
  approvalRef: string | null;
  operatorUser: string | null;
  undoRunId: string | null;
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
  plan(tx: Tx, input: PlanInput): Promise<RepairPlanRow[]>;
  /** Journal lines the row would post under its decision, for the effective CSV. */
  preview?(tx: Tx, item: ApprovedRow, input: PlanInput): Promise<EffectiveLine[]>;
  step: RepairStep;
}

/** Audit of a run (repairAudit.ts and repairUndo.ts, PR-11.F1b). Without it the CLI refuses --apply and --undo. */
export interface RepairRunAudit {
  /** Own transaction, before the first batch. */
  startRun(ctx: RepairRunContext, plan: RepairPlan, matches: readonly RowMatch[]): Promise<void>;
  endRun(ctx: RepairRunContext, status: 'completed' | 'failed', outcomes: readonly RowOutcome[]): Promise<void>;
}

export interface RepairCliDeps {
  audit?: RepairRunAudit;
  now?: () => Date;
  log?: (line: string) => void;
}

const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 500;
const DEFAULT_TIMEOUT_S = 300;
const VALUE_FLAGS = [
  'out', 'decisions', 'approved-plan', 'approved-hash', 'approved-by', 'approval-ref', 'operator-user', 'undo', 'resume', 'batch-size', 'timeout',
] as const;
const SWITCHES = ['apply', 'allow-active-sessions'];
/** What every write needs (question #1); there is no switch that skips it. */
const APPLY_NEEDS = ['approved-plan', 'approved-hash', 'approved-by', 'approval-ref', 'operator-user'];
const UNDO_NEEDS = ['approved-by', 'approval-ref', 'operator-user'];
const WRITE_ONLY = ['approved-plan', 'approved-hash', 'approved-by', 'approval-ref', 'resume'];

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
  const mode = given.has('undo') ? 'undo' : given.has('apply') ? 'apply' : 'dry-run';
  const missing = (needs: readonly string[]) => needs.filter((n) => !given.has(n)).map((n) => `--${mode} needs --${n}`);
  const batchSize = wholeNumber(given.get('batch-size'), DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE);
  const timeoutS = wholeNumber(given.get('timeout'), DEFAULT_TIMEOUT_S, 86_400);
  const approvedHash = get('approved-hash')?.toLowerCase() ?? null;
  if (given.has('undo') && given.has('apply')) problems.push('use either --apply or --undo');
  if (mode === 'apply') problems.push(...missing(APPLY_NEEDS));
  if (mode === 'undo') problems.push(...missing(UNDO_NEEDS));
  if (mode === 'dry-run') problems.push(...WRITE_ONLY.filter((n) => given.has(n)).map((n) => `--${n} only goes with --apply`));
  if (approvedHash !== null && !/^[0-9a-f]{12}$/.test(approvedHash)) problems.push('--approved-hash is the 12 characters of the memo');
  if (batchSize === null) problems.push(`--batch-size is a whole number up to ${MAX_BATCH_SIZE}`);
  if (timeoutS === null) problems.push('--timeout is a whole number of seconds');
  refuse(problems);
  return {
    mode, approvedHash, out: get('out'), decisions: get('decisions'), approvedPlan: get('approved-plan'), approvedBy: get('approved-by'),
    approvalRef: get('approval-ref'), operatorUser: get('operator-user'), undoRunId: get('undo'), resumeRunId: get('resume'),
    batchSize: batchSize ?? DEFAULT_BATCH_SIZE, timeoutMs: (timeoutS ?? DEFAULT_TIMEOUT_S) * 1000, allowActiveSessions: given.has('allow-active-sessions'),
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
}

const fileOf = (out: string, suffix: string): string => `${out.replace(/\.csv$/i, '')}.${suffix}`;
const outOf = ({ script, args, now }: Session): string => args.out ?? `${script.name}-${now.toISOString().replace(/[:.]/g, '-')}.csv`;

async function planNow(tx: Tx, s: Session): Promise<RepairPlan> {
  return buildRepairPlan(s.script.name, s.script.version, await s.script.plan(tx, { now: s.now, options: s.args.options }));
}

function logClasses(s: Session, plan: RepairPlan): void {
  const classes = [...new Set(plan.rows.map((r) => r.cls))].sort();
  s.log(`Rows: ${classes.map((c) => `${c} ${plan.rows.filter((r) => r.cls === c).length}`).join(', ') || 'none'}`);
}

const approvedOf = (matches: readonly RowMatch[]): ApprovedRow[] =>
  matches.flatMap((m) => (m.status === 'apply' && m.row ? [{ row: m.row, decision: m.decision, counter: m.counter }] : []));

/** Rows this script leaves to someone: the classes it never writes, unless a choice covers them. */
const leavesRows = (plan: RepairPlan): boolean => plan.rows.some((r) => !needsApproval(r));

async function dryRun(s: Session): Promise<number> {
  const out = outOf(s);
  const found = await readPlanTx(async (tx) => {
    const plan = await planNow(tx, s);
    // Only here: at the apply the hash binds the decisions, and a row that no longer takes its own counts as changed.
    refuse(decisionProblems(plan, s.decisions));
    const matches = matchApproval(plan, { rows: approvalRows(plan) }, s.decisions);
    const effective: { item: ApprovedRow; lines: EffectiveLine[] }[] = [];
    for (const item of approvedOf(matches)) {
      effective.push({ item, lines: (await s.script.preview?.(tx, item, { now: s.now, options: s.args.options })) ?? [] });
    }
    return {
      plan, matches, effective, instance: await readInstance(tx), attempt: await nextAttempt(tx, plan.planHash, s.decisions),
      corrections: await correctionRows(tx, s.script.name, plan.rows),
    };
  }, { timeoutMs: s.args.timeoutMs });

  const { plan, attempt, instance } = found;
  const decided = s.args.decisions !== null || !needsDecisions(plan);
  const approvalHash = decided ? approvalHashOf(plan.planHash, s.decisions, attempt) : null;
  writePlanCsv(out, plan, new Map(found.matches.map((m) => [m.key, { decision: m.decision }])));
  if (found.corrections.length > 0) writeCorrectionsCsv(fileOf(out, 'corrections.csv'), found.corrections);
  if (decided) writeEffectiveCsv(fileOf(out, 'effective.csv'), found.effective);
  const manifest = buildManifest(plan, { instance, options: s.args.options, approvalHash, attempt, operator: s.args.operatorUser, now: s.now });
  // Last: a manifest means the other files are complete.
  writeFileSync(fileOf(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });

  logClasses(s, plan);
  const gone = s.decisions.filter((d) => !plan.rows.some((r) => r.key === d.key));
  if (gone.length > 0) s.log(`Decisions for rows no longer in the plan: ${gone.map((d) => d.key).join(', ')}`);
  s.log(`Files: ${out}, ${fileOf(out, 'manifest.json')}${decided ? `, ${fileOf(out, 'effective.csv')}` : ''}${found.corrections.length > 0 ? `, ${fileOf(out, 'corrections.csv')}` : ''}`);
  s.log(approvalHash
    ? `approvalHash: ${approvalHash.slice(0, APPROVED_HASH_LENGTH)} (valid until ${manifest.expiresAt})`
    : 'Rows wait for a decision: fill the decision column and run again with --decisions <csv>.');
  s.log('Dry run: nothing written to the database.');
  return leavesRows(plan) || found.matches.some((m) => m.status !== 'apply') ? 1 : 0;
}

/** Active user of --operator-user who may see the audit trail. */
async function findOperator(username: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { username }, select: { id: true, role: true, isActive: true } });
  if (!user?.isActive || !(await can(user.role, 'audit', 'view'))) {
    throw new Error(`--operator-user ${username} is not an active user with access to the audit trail`);
  }
  return user.id;
}

function exitCodeOf(plan: RepairPlan, matches: readonly RowMatch[], outcomes: readonly RowOutcome[]): number {
  const changedLater = new Set(outcomes.filter((o) => o.status === 'changed-since-plan').map((o) => o.key));
  const changed = matches.filter((m) => m.status === 'changed-since-plan' || changedLater.has(m.key));
  if (matches.length > 0 && changed.length === matches.length) return 3;
  return leavesRows(plan) || changed.length > 0 || matches.some((m) => m.status !== 'apply') ? 1 : 0;
}

/** Writes the result CSV (before and after), the run's audit rows and the approved rows. */
async function runApproved(
  s: Session, audit: RepairRunAudit, ctx: RepairRunContext, plan: RepairPlan, matches: readonly RowMatch[],
): Promise<number> {
  const rows = approvedOf(matches);
  const out = outOf(s);
  const writeResult = (outcomes: readonly RowOutcome[], overwrite: boolean): void => {
    const status = new Map<string, string>([...matches, ...outcomes].map((m) => [m.key, m.status === 'applied' ? 'yes' : m.status === 'apply' ? 'no' : m.status]));
    const mark = { runId: ctx.runId, approvedBy: ctx.approvedBy };
    writePlanCsv(out, plan, new Map(matches.map((m) => [m.key, { ...mark, decision: m.decision, applied: status.get(m.key) }])), overwrite);
  };
  writeResult([], false);
  logClasses(s, plan);
  if (rows.length === 0 && !matches.some((m) => m.status === 'skipped-by-decision')) {
    s.log('No approved row is left to write.');
    return exitCodeOf(plan, matches, []);
  }
  if (rows.some((r) => r.row.cls === 'irreversible')) await runBatchTx((tx) => assertWriteFreeze(tx, ctx));
  await audit.startRun(ctx, plan, matches);
  s.log(`Run ${ctx.runId}: ${rows.length} row(s), approved by ${ctx.approvedBy} (${ctx.approvalRef})`);
  let outcomes: readonly RowOutcome[] = [];
  let failure: unknown = null;
  try {
    outcomes = await withRepairBatch(ctx, rows, s.script.step);
  } catch (e) {
    failure = e;
    if (e instanceof RepairBatchError) outcomes = e.outcomes;
  }
  writeResult(outcomes, true);
  s.log(`${failure ? 'Stopped' : 'Done'}: ${outcomes.filter((o) => o.status === 'applied').length} row(s) applied. Result: ${out}`);
  await audit.endRun(ctx, failure ? 'failed' : 'completed', outcomes);
  if (failure) throw failure;
  return exitCodeOf(plan, matches, outcomes);
}

async function apply(s: Session, audit: RepairRunAudit): Promise<number> {
  const { args, script } = s;
  // parseRepairArgs guarantees these for --apply.
  const [approvedPlan, approvedHash, approvedBy, approvalRef, operatorUser] =
    [args.approvedPlan ?? '', args.approvedHash ?? '', args.approvedBy ?? '', args.approvalRef ?? '', args.operatorUser ?? ''];
  const manifest = parseManifest(readFileSync(approvedPlan, 'utf8'));
  const instance = await readPlanTx((tx) => readInstance(tx));
  refuse(approvalProblems(manifest, { script: script.name, version: script.version, instance, options: args.options, decisions: s.decisions, approvedHash, now: s.now }));
  const operatorId = await findOperator(operatorUser);

  const lock = await acquireRunLock(script.name);
  if (!lock) throw new Error(`Another run of ${script.name} is active`);
  try {
    const approvalHash = approvalHashOf(manifest.planHash, s.decisions, manifest.attempt);
    const reuse = reuseProblem(await findApprovedRuns(prisma, approvalHash), args.resumeRunId);
    if (reuse) refuse([reuse]);
    const plan = await readPlanTx((tx) => planNow(tx, s), { timeoutMs: args.timeoutMs });
    // On a resume the rows the interrupted run repaired have left the plan.
    const matches = matchApproval(plan, manifest, s.decisions).filter((m) => m.row !== null || args.resumeRunId === null);
    const ctx: RepairRunContext = {
      script: script.name, version: script.version, runId: args.resumeRunId ?? randomUUID(), planHash: manifest.planHash, approvalHash,
      approvedBy, approvalRef, operatorId, applicationName: APPLICATION_NAME, allowActiveSessions: args.allowActiveSessions,
      batchSize: args.batchSize, now: s.now, lock, transaction: runBatchTx,
    };
    return await runApproved(s, audit, ctx, plan, matches);
  } finally {
    await lock.release();
  }
}

/** Exit code: 0 done, 1 done with rows left for review or skipped, 2 error, 3 every approved row changed since the plan. */
export async function runRepairCli(script: RepairScript, argv: readonly string[], deps: RepairCliDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  try {
    const args = parseRepairArgs(argv, script);
    process.env.PGAPPNAME = APPLICATION_NAME;
    const target = databaseTarget();
    log(`${script.name} ${args.mode} on database ${target.database} at ${target.host}:${target.port}`);
    const decisions = args.decisions ? parseDecisionsCsv(readFileSync(args.decisions, 'utf8')) : [];
    const session: Session = { script, args, now: (deps.now ?? (() => new Date()))(), log, decisions };
    if (args.mode === 'dry-run') return await dryRun(session);
    // Every write is audited: without the run audit (PR-11.F1b) nothing may be applied or undone.
    if (args.mode === 'undo' || !deps.audit) throw new Error(`--${args.mode} needs the run audit, which is not connected`);
    return await apply(session, deps.audit);
  } catch (e) {
    log(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

/** Entry point of a script file: `if (require.main === module) void repairMain(script)`. */
export async function repairMain(script: RepairScript, deps?: RepairCliDeps): Promise<void> {
  process.exitCode = await runRepairCli(script, process.argv.slice(2), deps);
  await prisma.$disconnect();
}
