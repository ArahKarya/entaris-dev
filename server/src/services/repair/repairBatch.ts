// Runs the approved rows of a repair in short transactions (plan step 11 §2.2, §2.5).

import { Client } from 'pg';
import { prisma } from '../../lib/prisma';
import { STOCK_BUSY, hasSqlState } from '../../utils/errors';
import { PERIOD_BUSY } from '../../utils/periodGuard';
import { findAleJournalMismatches, type AleMismatchRow } from '../ledger/aleSyncCheck';
import { findUnbalancedAleGroups } from '../ledger/ledgerAudit/sections/aleGroups';
import { mayWrite, takesDecision, type ApprovedRow } from './repairApproval';
import { decisionOf, recordRepairDecision } from './repairDecisions';
import type { Tx } from './repairPlan';

/** The session lock that keeps a second run of the same script out. */
export interface RunLock {
  /** Throws when the connection holding the lock is gone. */
  assertHeld(): Promise<void>;
  release(): Promise<void>;
}

export interface RepairRunContext {
  script: string;
  version: number;
  runId: string;
  planHash: string;
  approvalHash: string;
  approvedBy: string;
  approvalRef: string;
  /** User id of --operator-user. */
  operatorId: string;
  /** application_name of this run's own connections (assertWriteFreeze). */
  applicationName: string;
  allowActiveSessions: boolean;
  batchSize: number;
  /** Start of the run; every date the run writes derives from it. */
  now: Date;
  lock: RunLock;
  /** One batch transaction: runBatchTx, or the rolled-back transaction of a test. */
  transaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  /** Key of the plan row being applied, set by withRepairBatch: the audit rows of its changes carry it. */
  rowKey?: string;
}

/** Journals a step touched or created, for the ledger postcondition. */
export interface StepResult {
  journalIds?: readonly string[];
}

export interface RepairStep {
  /** True when the step touches journals or ledger rows: the ledger postcondition runs on them. */
  ledger: boolean;
  /** Each row in a transaction of its own, whatever --batch-size says: for a row that locks a whole table (DDL). */
  ownTransaction?: boolean;
  /** Takes the row locks of the batch in the order of stockLocks.ts; no writes. */
  lock(tx: Tx, items: readonly ApprovedRow[]): Promise<void>;
  /** key -> RepairPlanRow.fingerprint read again after the locks; a missing key is a row that is gone. */
  current(tx: Tx, items: readonly ApprovedRow[], ctx: RepairRunContext): Promise<ReadonlyMap<string, string>>;
  /** Rows it names alike are written in one batch or not at all, also past the batch size; each row on its own without it. */
  together?(item: ApprovedRow): string;
  /** Existing journals the row touches (their causes are compared before and after). */
  journalIds?(item: ApprovedRow): readonly string[];
  /** Writes one row and records every change with recordRepairItem, passing on this `ctx` (it names the row). */
  apply(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult | void>;
  /**
   * Once per batch after its rows, e.g. stored balances by delta. Throw to roll the batch back. A change
   * recorded here belongs to no plan row: with an undo, it makes the undo of a run with irreversible
   * rows refused. A script that has such rows records what it can take back per row, in `apply`.
   */
  finish?(tx: Tx, applied: readonly ApprovedRow[], ctx: RepairRunContext): Promise<StepResult | void>;
}

export interface RowOutcome {
  key: string;
  status: 'applied' | 'changed-since-plan';
}

/** Batch transaction limits (plan §2.2): fail fast behind a user instead of queueing. */
const LOCK_TIMEOUT = '5s';
const STATEMENT_TIMEOUT = '60s';
const BATCH_TX_TIMEOUT_MS = 300_000;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 200;
/**
 * Serialization failure (P2034 is Prisma's name for it), deadlock, and a lock wait past LOCK_TIMEOUT,
 * also as the BusinessError the stock and fiscal-year locks make of it: the batch rolled back whole, so
 * it may run again.
 */
const RETRYABLE = ['40001', 'P2034', '40P01', '55P03', STOCK_BUSY, PERIOD_BUSY];

/** A batch failed for good; `outcomes` are the rows of the batches committed before it. */
export class RepairBatchError extends Error {
  readonly outcomes: readonly RowOutcome[];
  constructor(message: string, outcomes: readonly RowOutcome[], cause: unknown) {
    super(message, { cause });
    this.name = 'RepairBatchError';
    this.outcomes = outcomes;
  }
}

/**
 * Takes the session lock of a script on its own connection, or returns null when another run holds it.
 * A session lock belongs to one connection: taken through the Prisma pool it would sit on whichever
 * connection served the query, and the next batch could run on another one.
 */
export async function acquireRunLock(script: string, databaseUrl: string | undefined = process.env.DATABASE_URL): Promise<RunLock | null> {
  const client = new Client({ connectionString: databaseUrl, keepAlive: true });
  let lost: Error | null = null;
  // Without a listener a dropped connection would end the process in the middle of a batch.
  client.on('error', (e) => { lost = e; });
  await client.connect();
  try {
    const { rows } = await client.query<{ held: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [`repair:${script}`]);
    if (!rows[0]?.held) {
      await client.end();
      return null;
    }
  } catch (e) {
    await client.end().catch(() => undefined);
    throw e;
  }
  return {
    assertHeld: async () => {
      if (!lost) await client.query('SELECT 1').catch((e: Error) => { lost = e; });
      if (lost) throw new Error('The connection holding the run lock is gone; another run may have started.', { cause: lost });
    },
    release: () => client.end(),
  };
}

/**
 * Refuses a run with irreversible rows while another session is connected to the database (question
 * #19): users must not post between the backup and the verification. The run's own connections carry
 * `applicationName`; when this session does not (DATABASE_URL sets application_name itself), own and
 * foreign sessions cannot be told apart and the run is refused as well.
 */
export async function assertWriteFreeze(
  tx: Tx,
  run: Pick<RepairRunContext, 'applicationName' | 'allowActiveSessions'>,
): Promise<void> {
  if (run.allowActiveSessions) return;
  const [own] = await tx.$queryRaw<{ name: string }[]>`SELECT current_setting('application_name') AS name`;
  if (own.name !== run.applicationName) throw new Error('This run cannot recognize its own connections: remove application_name from DATABASE_URL.');
  // Another role's backend_type is hidden (null) from an ordinary role; server processes have no usesysid.
  const others = await tx.$queryRaw<{ label: string }[]>`
    SELECT COALESCE(NULLIF(application_name, ''), 'unnamed') || ' (pid ' || pid || ')' AS label
      FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid() AND usesysid IS NOT NULL
       AND COALESCE(backend_type, 'client backend') = 'client backend'
       AND application_name IS DISTINCT FROM ${run.applicationName}
     ORDER BY pid`;
  if (others.length > 0) {
    throw new Error(`Other sessions are connected; stop the application first: ${others.map((o) => o.label).join(', ')}`);
  }
}

/** The transaction of one batch on the application's client. */
export function runBatchTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(fn, { maxWait: 10_000, timeout: BATCH_TX_TIMEOUT_MS });
}

type Mismatches = ReadonlyMap<string, AleMismatchRow>;

async function mismatchesOf(tx: Tx, journalIds: readonly string[]): Promise<Mismatches> {
  return new Map((await findAleJournalMismatches(tx, { journalIds })).rows.map((r) => [r.journalId, r]));
}

/**
 * Ledger postcondition of a batch: every journal it touched has balanced ledger rows in one fiscal year,
 * and no difference with its lines that was not there `before` (another cause, or a larger amount).
 */
async function assertLedgerSound(tx: Tx, journalIds: readonly string[], before: Mismatches): Promise<void> {
  const groups = await findUnbalancedAleGroups(tx, { journalIds });
  const worse = [...(await mismatchesOf(tx, journalIds)).values()].filter((m) => {
    const old = before.get(m.journalId);
    return !old || old.cause !== m.cause || m.difference.gt(old.difference);
  });
  const problems = [
    ...groups.map((g) => `${g.label} ${g.fiscalYearCount > 1 ? 'is split over fiscal years' : `is off by ${g.difference}`}`),
    ...worse.map((m) => `${m.entryNumber ?? m.journalId} now has ${m.cause}`),
  ];
  if (problems.length > 0) throw new Error(`Ledger postcondition failed, the batch was rolled back: ${problems.join('; ')}`);
}

/** One transaction of a run: the run lock is still held, the limits above, and a retry after a conflict. */
export function runLimitedTx<T>(ctx: Pick<RepairRunContext, 'lock' | 'transaction'>, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withRetry(async () => {
    await ctx.lock.assertHeld();
    return ctx.transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('lock_timeout', ${LOCK_TIMEOUT}, true), set_config('statement_timeout', ${STATEMENT_TIMEOUT}, true)`;
      return fn(tx);
    });
  });
}

/** Applies one row; a row that waited for the accountant leaves its decision, also one that changes no data ('accept'). */
async function applyRow(tx: Tx, ctx: RepairRunContext, item: ApprovedRow, step: RepairStep): Promise<StepResult | void> {
  if (takesDecision(item.row)) await recordRepairDecision(tx, ctx, decisionOf(item));
  return step.apply(tx, item, { ...ctx, rowKey: item.row.key });
}

function runBatch(ctx: RepairRunContext, items: readonly ApprovedRow[], step: RepairStep, frozen: boolean): Promise<RowOutcome[]> {
  return runLimitedTx(ctx, async (tx) => {
    if (frozen) await assertWriteFreeze(tx, ctx);
    await step.lock(tx, items);
    const current = await step.current(tx, items, ctx);
    const same = items.filter((i) => current.get(i.row.key) === i.row.fingerprint);
    const known = same.flatMap((i) => step.journalIds?.(i) ?? []);
    const before = step.ledger && known.length > 0 ? await mismatchesOf(tx, known) : new Map<string, AleMismatchRow>();
    const results: (StepResult | void)[] = [];
    for (const item of same) results.push(await applyRow(tx, ctx, item, step));
    if (same.length > 0) results.push(await step.finish?.(tx, same, ctx));
    if (step.ledger) {
      const touched = [...new Set([...known, ...results.flatMap((r) => r?.journalIds ?? [])])];
      if (touched.length > 0) await assertLedgerSound(tx, touched, before);
    }
    const applied = new Set(same);
    return items.map((i): RowOutcome => ({ key: i.row.key, status: applied.has(i) ? 'applied' : 'changed-since-plan' }));
  });
}

async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (attempt >= MAX_RETRIES || !RETRYABLE.some((state) => hasSqlState(e, state))) throw e;
      await new Promise((resolve) => { setTimeout(resolve, RETRY_BASE_MS * (attempt + 1) * (0.5 + Math.random())); });
    }
  }
}

/** The rows in batches of `size`, in order; rows of one group (RepairStep.together) are not split. */
export function batchesOf(rows: readonly ApprovedRow[], size: number, together: (item: ApprovedRow) => string = (i) => i.row.key): ApprovedRow[][] {
  const groups = new Map<string, ApprovedRow[]>();
  for (const row of rows) groups.set(together(row), [...(groups.get(together(row)) ?? []), row]);
  const batches: ApprovedRow[][] = [];
  for (const group of groups.values()) {
    const last = batches.at(-1);
    if (last && last.length + group.length <= size) last.push(...group);
    else batches.push([...group]);
  }
  return batches;
}

/**
 * Applies the approved rows in batches, each in its own transaction: locks, then the fingerprints read
 * again and compared, the step, and the postconditions. A row that changed is left alone. A failing
 * batch rolls back whole and stops the run with RepairBatchError; earlier batches stay committed.
 */
export async function withRepairBatch(ctx: RepairRunContext, rows: readonly ApprovedRow[], step: RepairStep): Promise<RowOutcome[]> {
  const unapproved = rows.filter((r) => !mayWrite(r));
  if (unapproved.length > 0) throw new Error(`Rows without an approval reached the batch: ${unapproved.map((r) => r.row.key).join(', ')}`);
  const frozen = rows.some((r) => r.row.cls === 'irreversible');
  const size = step.ownTransaction ? 1 : ctx.batchSize;
  let outcomes: readonly RowOutcome[] = [];
  for (const items of batchesOf(rows, size, step.together)) {
    try {
      outcomes = [...outcomes, ...(await runBatch(ctx, items, step, frozen))];
    } catch (e) {
      throw new RepairBatchError(e instanceof Error ? e.message : String(e), outcomes, e);
    }
  }
  return [...outcomes];
}
