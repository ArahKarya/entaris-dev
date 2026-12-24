import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { expect } from 'vitest';
import { readDryRun, type DryRunReading, type RepairScript } from '../../scripts/repair/lib/repairCli';
import { registryEntry } from '../../services/repair/registry';
import {
  approvalHashOf, approvalProblems, findApprovedRuns, matchApproval, needsDecisions, reuseProblem, APPROVED_HASH_LENGTH, type ApprovedRow, type RepairDecision, type RowMatch,
} from '../../services/repair/repairApproval';
import { endRun, loadAppliedKeys, startRun } from '../../services/repair/repairAudit';
import { RepairBatchError, withRepairBatch, type RepairRunContext, type RowOutcome } from '../../services/repair/repairBatch';
import { buildManifest, readInstance, type RepairManifest } from '../../services/repair/repairManifest';
import { buildRepairPlan } from '../../services/repair/repairPlan';
import { undoRun, type UndoResult } from '../../services/repair/repairUndo';
import { findApSubledgerDiffs, findArSubledgerDiffs, findCustomerDepositDiffs } from '../../services/ledger/arSubledgerCheck';
import { findVendorDepositDiffs } from '../../services/purchasing/purchaseSubledgerCheck';
import { registerDifferences, type RegisterName } from './registerFixture';
import { inSavepoint, type Tx } from './routeHarness';

/** Decisions as the accountant fills them in: key -> decision, or decision and counter account. */
export type Decisions = Readonly<Record<string, string | { decision: string; counter: string }>>;

export interface DryRunArgs {
  mode: 'dry-run';
  now: Date;
  options?: Record<string, string>;
  /** Second dry run; without it a plan with rows to decide has no approvalHash. */
  decisions?: Decisions;
}

/** `effective` and `corrections` are what the command line writes to its files. */
export interface DryRunResult extends Pick<DryRunReading, 'plan' | 'matches' | 'effective' | 'corrections' | 'blockers'> {
  manifest: RepairManifest;
  decisions: Decisions | undefined;
}

export interface ApplyArgs {
  mode: 'apply';
  now: Date;
  approved: DryRunResult;
  /** Default those of the dry run; others are refused, as on the command line. */
  decisions?: Decisions;
  /** Finishes a run that stopped without an end. */
  resumeRunId?: string;
  /** A failing batch stands for a process that died: the run keeps no end and can be resumed. */
  crash?: boolean;
  batchSize?: number;
}

export interface ApplyResult {
  runId: string;
  matches: RowMatch[];
  outcomes: RowOutcome[];
}

export interface UndoArgs {
  mode: 'undo';
  now: Date;
  runId: string;
  approvalRef?: string;
  blockedBy?: readonly string[];
}

const decisionList = (decisions: Decisions = {}): RepairDecision[] => Object.entries(decisions).map(([key, d]) => (
  typeof d === 'string' ? { key, decision: d, counter: '' } : { key, ...d }));

const refuse = (problems: readonly string[]): void => {
  if (problems.length > 0) throw new Error(`Refused: ${problems.join('; ')}`);
};

/** The session lock of a run needs its own connection, which cannot see the test's transaction; the lock itself is tested in repairPlanApproval. */
const NO_LOCK = { assertHeld: async () => undefined, release: async () => undefined };

const operatorOf = async (tx: Tx): Promise<string> =>
  (await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } })).id;

/** Runs `fn` in a READ ONLY savepoint, so a dry run that writes or locks a row fails here as in readPlanTx. */
async function readOnly<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  await tx.$executeRawUnsafe('SAVEPOINT repair_plan');
  try {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return await fn();
  } finally {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT repair_plan');
  }
}

async function dryRun(script: RepairScript, { now, options = {}, decisions }: DryRunArgs, tx: Tx): Promise<DryRunResult> {
  const given = decisionList(decisions);
  const { plan, matches, effective, corrections, instance, attempt, blockers } = await readOnly(tx, () => readDryRun(tx, script, { now, options }, given));
  const approvalHash = decisions || !needsDecisions(plan) ? approvalHashOf(plan.planHash, given, attempt) : null;
  const manifest = buildManifest(plan, { instance, options, approvalHash, attempt, operator: null, now });
  return { plan, manifest, matches, effective, corrections, blockers, decisions };
}

async function apply(script: RepairScript, args: ApplyArgs, tx: Tx): Promise<ApplyResult> {
  const { now, approved: { manifest }, resumeRunId = null } = args;
  const decisions = decisionList(args.decisions ?? args.approved.decisions);
  const { name, version } = script;
  const approvalHash = approvalHashOf(manifest.planHash, decisions, manifest.attempt);
  refuse(approvalProblems(manifest, {
    script: name, version, instance: await readInstance(tx), options: manifest.options, decisions, now,
    approvedHash: (manifest.approvalHash ?? '').slice(0, APPROVED_HASH_LENGTH),
  }));
  const reuse = reuseProblem(await findApprovedRuns(tx, approvalHash), resumeRunId);
  if (reuse) refuse([reuse]);
  refuse(await readOnly(tx, async () => (await script.blockers?.(tx, { now, options: manifest.options, resumeRunId })) ?? []));
  const plan = await readOnly(tx, async () => buildRepairPlan(name, version, await script.plan(tx, { now, options: manifest.options })));
  const matches = matchApproval(plan, manifest, decisions, await loadAppliedKeys(tx, resumeRunId));
  const rows = matches.flatMap((m): ApprovedRow[] => (m.status === 'apply' && m.row ? [{ row: m.row, decision: m.decision, counter: m.counter }] : []));
  const ctx: RepairRunContext = {
    script: name, version, runId: resumeRunId ?? randomUUID(), planHash: manifest.planHash, approvalHash, approvedBy: 'Akuntan Uji',
    approvalRef: 'MEMO-UJI-1', operatorId: await operatorOf(tx), applicationName: '', allowActiveSessions: true,
    batchSize: args.batchSize ?? 25, now, lock: NO_LOCK, transaction: (fn) => inSavepoint(tx, fn),
  };
  await startRun(ctx, plan, matches);
  try {
    const outcomes = await withRepairBatch(ctx, rows, script.step);
    await endRun(ctx, 'completed', outcomes);
    return { runId: ctx.runId, matches, outcomes };
  } catch (e) {
    if (!args.crash) await endRun(ctx, 'failed', e instanceof RepairBatchError ? e.outcomes : []);
    throw e;
  }
}

async function undo(script: RepairScript, args: UndoArgs, tx: Tx): Promise<UndoResult> {
  if (!script.undo) throw new Error(`${script.name} has no undo`);
  return undoRun(args.runId, script.undo, {
    script: script.name, approvedBy: 'Akuntan Uji', approvalRef: args.approvalRef ?? 'MEMO-UJI-UNDO', operatorId: await operatorOf(tx), now: args.now,
    blockedBy: args.blockedBy ?? registryEntry(script.name)?.undoBlockedBy ?? [], lock: NO_LOCK, transaction: (fn) => inSavepoint(tx, fn),
  });
}

/**
 * One command of a repair script on the test's rolled-back transaction, with the checks of the command
 * line but without its files: dry run, dry run with decisions, apply of such a dry run, undo. A script
 * scans the whole book; limit its plan to the fixture. The batch limits (lock_timeout 5 s,
 * statement_timeout 60 s) stay in force for the rest of the transaction.
 */
export function runRepairInTx(script: RepairScript, args: DryRunArgs, tx: Tx): Promise<DryRunResult>;
export function runRepairInTx(script: RepairScript, args: ApplyArgs, tx: Tx): Promise<ApplyResult>;
export function runRepairInTx(script: RepairScript, args: UndoArgs, tx: Tx): Promise<UndoResult>;
export function runRepairInTx(script: RepairScript, args: DryRunArgs | ApplyArgs | UndoArgs, tx: Tx): Promise<DryRunResult | ApplyResult | UndoResult> {
  if (args.mode === 'dry-run') return dryRun(script, args, tx);
  return args.mode === 'apply' ? apply(script, args, tx) : undo(script, args, tx);
}

type Input = Omit<DryRunArgs, 'mode'>;

/** Rows written per table by this transaction so far, rolled-back savepoints included. */
async function rowsWritten(tx: Tx): Promise<Record<string, number>> {
  const rows = await tx.$queryRaw<{ name: string; n: number }[]>`
    SELECT relname AS name, (n_tup_ins + n_tup_upd + n_tup_del)::int AS n
      FROM pg_stat_xact_user_tables WHERE n_tup_ins + n_tup_upd + n_tup_del > 0 ORDER BY relname`;
  return Object.fromEntries(rows.map((r) => [r.name, r.n]));
}

/** Rule 9 (a): the dry run, with or without decisions, its previews included, takes no row lock and writes no row of any table, audit_trail included. */
export async function assertDryRunWritesNothing(script: RepairScript, input: Input, tx: Tx): Promise<DryRunResult> {
  const before = await rowsWritten(tx);
  const result = await runRepairInTx(script, { mode: 'dry-run', ...input }, tx);
  expect(await rowsWritten(tx), 'rows written by the dry run').toEqual(before);
  return result;
}

/** Rule 9 (c): after an apply, a new dry run and apply with the same decisions change nothing but the audit trail. */
export async function assertRepairIdempotent(script: RepairScript, input: Input, tx: Tx): Promise<void> {
  const before = await rowsWritten(tx);
  const approved = await runRepairInTx(script, { mode: 'dry-run', ...input }, tx);
  await runRepairInTx(script, { mode: 'apply', now: input.now, approved }, tx);
  const { audit_trail: _old, ...rest } = before;
  const { audit_trail: _new, ...after } = await rowsWritten(tx);
  expect(after, 'rows written by the second apply').toEqual(rest);
}

/**
 * Rule 9 (f): applies the plan, undoes it, and finds `snapshot` as before; the undone run cannot be undone
 * again and its approval cannot be used again. The snapshot must show what the script repairs.
 */
export async function assertUndoRestores(script: RepairScript, input: Input, tx: Tx, snapshot: () => Promise<unknown>): Promise<ApplyResult> {
  const before = await snapshot();
  const approved = await runRepairInTx(script, { mode: 'dry-run', ...input }, tx);
  const run = await runRepairInTx(script, { mode: 'apply', now: input.now, approved }, tx);
  expect(await snapshot(), 'the snapshot does not show the repair').not.toEqual(before);
  const undoArgs: UndoArgs = { mode: 'undo', now: input.now, runId: run.runId };
  await runRepairInTx(script, undoArgs, tx);
  expect(await snapshot(), 'state after the undo').toEqual(before);
  await expect(runRepairInTx(script, undoArgs, tx)).rejects.toThrow('was already undone');
  await expect(runRepairInTx(script, { mode: 'apply', now: input.now, approved }, tx)).rejects.toThrow('already used by run');
  return run;
}

/** Journals of the years (stored year, date, or one ledger row of theirs) with their lines and all their ledger rows, whole rows. */
async function yearSnapshot(tx: Tx, fyIds: readonly string[]): Promise<{ id: string; row: unknown }[]> {
  const inYears = (t: string) => Prisma.raw(`(${t}.fiscal_year_id = f.id OR (${t}.date + interval '7 hours')::date BETWEEN f.start_date::date AND f.end_date::date)`);
  return tx.$queryRaw`
    WITH f AS (SELECT * FROM fiscal_years WHERE id = ANY(${[...fyIds]}::text[])),
    refs AS (
      SELECT j.id FROM journal_entries j JOIN f ON ${inYears('j')}
      UNION SELECT e.reference_id FROM accounting_ledger_entries e JOIN f ON ${inYears('e')}
    )
    SELECT j.id, to_jsonb(j) AS row FROM journal_entries j WHERE j.id IN (SELECT id FROM refs)
    UNION ALL SELECT l.id, to_jsonb(l) FROM journal_entry_accounts l WHERE l.journal_entry_id IN (SELECT id FROM refs)
    UNION ALL SELECT e.id, to_jsonb(e) FROM accounting_ledger_entries e WHERE e.reference_id IN (SELECT id FROM refs)
    ORDER BY id`;
}

/** Rule 9 (e): `run` leaves every journal and ledger row that touches the closed years as it was, and adds none. */
export async function assertClosedYearUntouched<T>(tx: Tx, fyIds: readonly string[], run: () => Promise<T>): Promise<T> {
  const before = await yearSnapshot(tx, fyIds);
  expect(before.length, 'the closed years hold no journal: the check would prove nothing').toBeGreaterThan(0);
  const result = await run();
  expect(await yearSnapshot(tx, fyIds), 'rows of the closed years').toEqual(before);
  return result;
}

export interface ImpactScope {
  partyIds: readonly string[];
  /** Registers to compare on `day` (YYYY-MM-DD). */
  registers?: { names: readonly RegisterName[]; day: string };
}

interface Difference {
  label: string;
  amount: Prisma.Decimal;
}

/** Differences of the scope's parties and of the ledger rows without a party, per side, and of the register accounts. */
async function differences(tx: Tx, { partyIds, registers }: ImpactScope): Promise<Map<string, Difference>> {
  // Unscoped: with partyIds the finders leave the rows without a party out.
  const sides = {
    AR: await findArSubledgerDiffs(tx), AP: await findApSubledgerDiffs(tx),
    CUSTOMER_DEPOSIT: await findCustomerDepositDiffs(tx), VENDOR_DEPOSIT: await findVendorDepositDiffs(tx),
  };
  const register = registers ? await registerDifferences(tx, registers.day, registers.names) : new Map<string, { toString(): string }>();
  return new Map([
    ...Object.entries(sides).flatMap(([role, rows]) => rows
      .filter((r) => r.partyId === null || partyIds.includes(r.partyId))
      .map((r): [string, Difference] => [`${role} ${r.partyId}`, { label: `${role} ${r.partyName ?? r.partyId ?? 'without a party'}`, amount: r.difference }])),
    ...[...register].map(([key, value]): [string, Difference] => [key, { label: key, amount: new Prisma.Decimal(value.toString()) }]),
  ]);
}

/**
 * Rule 9 (i): after `run` no party (four sides), no balance without a party on those accounts and no
 * register account differs from the ledger by more than before (Rp 0,01 tolerance).
 */
export async function assertImpactNotWorse<T>(tx: Tx, scope: ImpactScope, run: () => Promise<T>): Promise<T> {
  const before = await differences(tx, scope);
  const result = await run();
  const was = (key: string): Prisma.Decimal => before.get(key)?.amount ?? new Prisma.Decimal(0);
  const worse = [...(await differences(tx, scope))].filter(([key, now]) => now.amount.abs().gt(was(key).abs().plus('0.01')));
  const grown = worse.map(([key, now]) => `${now.label}: ${was(key).toFixed(2)} -> ${now.amount.toFixed(2)}`);
  expect(grown, `differences that grew: ${grown.join('; ')}`).toEqual([]);
  return result;
}
