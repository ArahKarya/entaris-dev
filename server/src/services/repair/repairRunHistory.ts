// Read side of the repair runs for the audit page (plan step 11, PR-11.U1). Runs and their rows are the
// audit rows repairAudit.ts wrote; nothing here writes, starts or undoes a run.

import { Prisma, type AuditLog } from '@prisma/client';
import { REPAIR_RUN, REPAIR_RUN_END, REPAIR_RUN_ENTITY, REPAIR_UNDO } from './repairApproval';
import { WINDOW_MARGIN_MS, type RunStatus } from './repairAudit';
import type { AuditPart } from './repairAuditRow';
import type { Tx } from './repairPlan';

/** The reads these functions need; the shared client and a transaction both have them. */
type Db = Pick<Tx, 'auditLog' | '$queryRaw'>;

export interface RepairRunUndo {
  at: Date;
  operator: string;
  approvedBy: string;
  approvalRef: string;
  /** Changes taken back. */
  items: number;
  /** Plan rows that stay repaired, because their change has no undo. */
  left: string[];
}

export interface RepairRunSummary {
  runId: string;
  script: string;
  startedAt: Date;
  /** Null while the run has no end: it is running, or it stopped halfway. `status` is `interrupted` then. */
  endedAt: Date | null;
  status: RunStatus;
  operator: string;
  approvedBy: string;
  approvalRef: string;
  planHash: string;
  approvalHash: string;
  /** Rows of the plan per RepairClass. */
  classes: Record<string, number>;
  /** Plan rows the run handled, also those a decision kept as they are; null while it has no end. */
  applied: number | null;
  undo: RepairRunUndo | null;
}

/** Audit rows of one repair script from before the runs, which carry no runId. */
export interface LegacyRepairGroup {
  script: string;
  action: string;
  rows: number;
  firstAt: Date;
  lastAt: Date;
  approvedBy: string[];
}

/** One audit row of a run, with the values before and after. */
export interface RepairRunRow extends Pick<AuditLog, 'id' | 'action' | 'entityType' | 'entityId' | 'oldValues' | 'newValues' | 'createdAt'> {
  part: AuditPart;
  /** Plan row it belongs to; null for a change made for the whole batch. */
  rowKey: string | null;
  /** How an undo takes the change back; null when it cannot, and on decisions and undone rows. */
  undoKind: string | null;
}

interface Paging {
  skip: number;
  take: number;
}

const WITH_USER = { user: { select: { fullName: true } } } as const;
type RunRow = Prisma.AuditLogGetPayload<{ include: typeof WITH_USER }>;

const fields = (json: Prisma.JsonValue | null): Record<string, unknown> => (json ?? {}) as Record<string, unknown>;
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

function undoOf(row: RunRow): RepairRunUndo {
  const meta = fields(row.viaMeta);
  const { items, left } = fields(row.newValues);
  return {
    at: row.createdAt, operator: row.user.fullName, approvedBy: text(meta.approvedBy), approvalRef: text(meta.approvalRef),
    items: Number(items ?? 0), left: (left as string[] | undefined) ?? [],
  };
}

function summaryOf(start: RunRow, end: RunRow | undefined, undo: RunRow | undefined): RepairRunSummary {
  const meta = fields(start.viaMeta);
  const ended = fields(end?.newValues ?? null);
  return {
    runId: start.entityId, script: text(meta.script), startedAt: start.createdAt, endedAt: end?.createdAt ?? null,
    status: (ended.status as RunStatus | undefined) ?? 'interrupted', operator: start.user.fullName,
    approvedBy: text(meta.approvedBy), approvalRef: text(meta.approvalRef), planHash: text(meta.planHash), approvalHash: text(meta.approvalHash),
    classes: (fields(start.newValues).classes as Record<string, number> | undefined) ?? {},
    applied: end ? Number((ended.rows as Record<string, number> | undefined)?.applied ?? 0) : null,
    undo: undo ? undoOf(undo) : null,
  };
}

async function summariesOf(db: Db, starts: readonly RunRow[]): Promise<RepairRunSummary[]> {
  const later = await db.auditLog.findMany({
    where: { entityType: REPAIR_RUN_ENTITY, entityId: { in: starts.map((s) => s.entityId) }, action: { in: [REPAIR_RUN_END, REPAIR_UNDO] } },
    include: WITH_USER, orderBy: { createdAt: 'asc' },
  });
  const find = (runId: string, action: string) => later.find((r) => r.entityId === runId && r.action === action);
  return starts.map((s) => summaryOf(s, find(s.entityId, REPAIR_RUN_END), find(s.entityId, REPAIR_UNDO)));
}

/** Runs, newest first, each with its undo. */
export async function listRepairRuns(db: Db, { skip, take }: Paging): Promise<{ data: RepairRunSummary[]; total: number }> {
  const where = { entityType: REPAIR_RUN_ENTITY, action: REPAIR_RUN };
  const starts = await db.auditLog.findMany({ where, include: WITH_USER, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take });
  return { data: await summariesOf(db, starts), total: await db.auditLog.count({ where }) };
}

/** Repairs from before the run framework, per script and audit action; the last one first. */
export async function listLegacyRepairs(db: Db): Promise<LegacyRepairGroup[]> {
  return db.$queryRaw<LegacyRepairGroup[]>`
    SELECT COALESCE(via_meta->>'script', action) AS script, action, COUNT(*)::int AS rows,
           MIN(created_at) AS "firstAt", MAX(created_at) AS "lastAt",
           COALESCE(ARRAY_AGG(DISTINCT via_meta->>'approvedBy') FILTER (WHERE via_meta->>'approvedBy' IS NOT NULL), '{}') AS "approvedBy"
      FROM audit_trail
     WHERE via = 'repair' AND via_meta->>'runId' IS NULL
     GROUP BY 1, 2
     ORDER BY MAX(created_at) DESC, 1, 2`;
}

/** One run, or null when there is none with this id. */
export async function getRepairRun(db: Db, runId: string): Promise<RepairRunSummary | null> {
  const start = await db.auditLog.findFirst({ where: { entityType: REPAIR_RUN_ENTITY, entityId: runId, action: REPAIR_RUN }, include: WITH_USER });
  return start ? (await summariesOf(db, [start]))[0] : null;
}

const marginSql = (at: Date, sign: 1 | -1): Prisma.Sql => Prisma.sql`${new Date(at.getTime() + sign * WINDOW_MARGIN_MS).toISOString()}::timestamp`;

/** Rows of a run other than those about the run itself: in the time of the run and in that of its undo, because only created_at is indexed for them. */
function rowsOfRun({ runId, startedAt, endedAt, undo }: RepairRunSummary): Prisma.Sql {
  const until = endedAt ? Prisma.sql`AND created_at <= ${marginSql(endedAt, 1)}` : Prisma.empty;
  const undone = undo ? Prisma.sql`OR created_at BETWEEN ${marginSql(undo.at, -1)} AND ${marginSql(undo.at, 1)}` : Prisma.empty;
  return Prisma.sql`
      FROM audit_trail
     WHERE via = 'repair' AND via_meta->>'runId' = ${runId} AND entity_type <> ${REPAIR_RUN_ENTITY}
       AND ((created_at >= ${marginSql(startedAt, -1)} ${until}) ${undone})`;
}

/** Changes, decisions and undone changes of a run in the order they were written: a batch writes many within one millisecond, seq orders those. */
export async function listRepairRunRows(db: Db, run: RepairRunSummary, { skip, take }: Paging): Promise<{ data: RepairRunRow[]; total: number }> {
  const rows = rowsOfRun(run);
  const data = await db.$queryRaw<RepairRunRow[]>`
    SELECT id, action, entity_type AS "entityType", entity_id AS "entityId", old_values AS "oldValues", new_values AS "newValues",
           created_at AS "createdAt", via_meta->>'part' AS part, via_meta->>'rowKey' AS "rowKey", via_meta->'undo'->>'kind' AS "undoKind"
    ${rows}
     ORDER BY created_at, (via_meta->>'seq')::int, id
     LIMIT ${take} OFFSET ${skip}`;
  const [{ total }] = await db.$queryRaw<{ total: number }[]>`SELECT COUNT(*)::int AS total ${rows}`;
  return { data, total };
}
