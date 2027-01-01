// `--request-approval`: puts a dry run, an undo or a close on the list a Super Admin decides (Jejak Audit >
// Perbaikan Data). Shared by repairCli.ts and the older scripts (plainApproval.ts).

import { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma';
import { can } from '../../../services/permissionService';
import { wholeRunHash, type RowMatch } from '../../../services/repair/repairApproval';
import { requestRepairApproval, type RepairApprovalRequestInput } from '../../../services/repair/repairApprovalRequests';
import { loadRun } from '../../../services/repair/repairAudit';
import { toJson } from '../../../services/repair/repairAuditRow';
import type { EffectiveRow } from '../../../services/repair/repairManifest';
import type { RepairPlan, RepairPlanRow } from '../../../services/repair/repairPlan';

export type ApprovalRequest = Omit<RepairApprovalRequestInput, 'requestedBy' | 'now'>;

/** A refusal the operator acts on (a flag, an operator, nothing to approve): printed as its message, without a stack. */
export class RepairRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepairRefusal';
  }
}

/** Rows kept with the request; the CSV of the dry run has all of them. */
export const SHOWN_ROWS = 500;

/** What a screen can show of one row. */
export interface RequestRow {
  key: string;
  action: string;
  document?: string;
  amount?: string;
  decision?: string;
  detail?: string;
}

export interface RequestAccount {
  account: string;
  name: string;
  debit: string;
  credit: string;
}

/** The stored manifest of a request; the client reads this shape (components/audit/repairRequests.ts). */
export function requestManifest(rows: readonly RequestRow[], accounts: readonly RequestAccount[] = []): Prisma.InputJsonValue {
  return toJson({ rows: rows.slice(0, SHOWN_ROWS), omitted: Math.max(0, rows.length - SHOWN_ROWS), accounts }) as Prisma.InputJsonValue;
}

/** Active user of --operator-user who may see the audit trail. */
export async function findOperator(username: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { username }, select: { id: true, role: true, isActive: true } });
  if (!user?.isActive || !(await can(user.role, 'audit', 'view'))) {
    throw new RepairRefusal(`--operator-user ${username} is not an active user with access to the audit trail`);
  }
  return user.id;
}

function accountTotals(effective: readonly EffectiveRow[]): RequestAccount[] {
  const zero = new Prisma.Decimal(0);
  const totals = effective.flatMap((e) => e.lines).reduce((map, line) => {
    const { name, debit, credit } = map.get(line.accountNumber) ?? { name: line.accountName, debit: zero, credit: zero };
    return new Map(map).set(line.accountNumber, { name, debit: debit.plus(line.debit), credit: credit.plus(line.credit) });
  }, new Map<string, { name: string; debit: Prisma.Decimal; credit: Prisma.Decimal }>());
  return [...totals].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([account, t]) => ({ account, name: t.name, debit: t.debit.toFixed(2), credit: t.credit.toFixed(2) }));
}

/** What the request shows of a row: the document, the amount and the decision. */
function shownRow(row: RepairPlanRow, decision: string): RequestRow {
  const document = row.detail.document === undefined || row.detail.document === null ? undefined : String(row.detail.document);
  return { key: row.key, action: row.action, document, amount: row.amount?.toFixed(2), decision, detail: row.cause };
}

/**
 * The request for a dry run of the repair framework: the rows that would be written, then the rows skipped,
 * with their decisions and the accounts. The Super Admin approves the skips too: the run records them.
 */
export function requestOfPlan({ plan, approvalHash, skipped, effective }: {
  plan: RepairPlan; approvalHash: string; skipped: readonly Pick<RowMatch, 'row' | 'decision'>[]; effective: readonly EffectiveRow[];
}): ApprovalRequest {
  const rows = effective.map(({ item: { row, decision } }) => shownRow(row, decision));
  const skips = skipped.flatMap(({ row, decision }) => (row ? [shownRow(row, decision)] : []));
  const total = effective.reduce((sum, { item }) => sum.plus(item.row.amount?.abs() ?? 0), new Prisma.Decimal(0));
  return {
    script: plan.script, action: 'run', planHash: plan.planHash, approvalHash, rowCount: rows.length, totalAmount: total,
    summary: `${rows.length} baris akan ditulis${skips.length > 0 ? `, ${skips.length} dilewati` : ''}`, manifest: requestManifest([...rows, ...skips], accountTotals(effective)),
  };
}

export async function requestOfRun(script: string, action: 'undo' | 'close', runId: string): Promise<ApprovalRequest> {
  const run = await loadRun(prisma, runId);
  if (!run || run.script !== script) throw new Error(`there is no run ${runId} of ${script}`);
  const summary = action === 'undo' ? `Batalkan run ${runId} (memo ${run.approvalRef})` : `Tutup run ${runId} apa adanya (memo ${run.approvalRef})`;
  return {
    script, action, planHash: wholeRunHash(action, script, runId), rowCount: 1, summary,
    manifest: requestManifest([{ key: runId, action, detail: run.startedAt.toISOString() }]),
  };
}

/** Stores the request under the operator's name and says what comes next. */
export async function requestApproval(operatorUser: string, request: ApprovalRequest, { now, log }: { now: Date; log: (line: string) => void }): Promise<void> {
  const requestedBy = await findOperator(operatorUser);
  const { id, status } = await prisma.$transaction((tx) => requestRepairApproval(tx, { ...request, requestedBy, now }));
  log(`Approval ${id}: ${status}. ${status === 'Approved' ? 'Use it' : 'A Super Admin decides it in Jejak Audit > Perbaikan Data; then use it'} with --approval ${id}`);
}
