// The approval of the older repair scripts, which have their own plan and no repairCli.ts (rule 23): the same
// flags, a hash over the rows they would write, and one transaction that uses the approval up and writes.
//
//   --request-approval --operator-user <username>   asks a Super Admin to approve exactly these rows
//   --apply --approval <id>                         writes them, once
//
// A script that can write must go through withPlainApproval or repairMain: __tests__/repairScan.test.ts checks it.

import { createHash } from 'node:crypto';
import { prisma } from '../../../lib/prisma';
import { REPAIR_APPROVAL_MISMATCH, requireRepairApproval, type RepairPermit } from '../../../services/repair/repairPermit';
import { canonicalJson, type Tx } from '../../../services/repair/repairPlan';
import { BusinessError } from '../../../utils/errors';
import { RepairRefusal, requestApproval, requestManifest, type RequestRow } from './approvalRequest';

export interface PlainApproval {
  requestApproval: boolean;
  approvalId: string | null;
  operatorUser: string | null;
}

/** Splits the approval flags off; `argv` keeps the rest, `--apply` included, for the script's own parser. */
export function takeApprovalFlags(all: readonly string[]): { argv: string[]; approval: PlainApproval } {
  const argv: string[] = [];
  const values = new Map<string, string>();
  let request = false;
  for (let i = 0; i < all.length; i++) {
    const flag = all[i];
    if (flag === '--approved-by') throw new RepairRefusal('--approved-by is gone: ask for an approval with --request-approval, then --apply --approval <id>.');
    if (flag === '--request-approval') request = true;
    else if (flag === '--approval' || flag === '--operator-user') {
      const value = all[++i]?.trim();
      if (!value || value.startsWith('--')) throw new RepairRefusal(`${flag} needs a value`);
      values.set(flag, value);
    } else argv.push(flag);
  }
  const approvalId = values.get('--approval') ?? null;
  const operatorUser = values.get('--operator-user') ?? null;
  const apply = argv.includes('--apply');
  if (apply && request) throw new RepairRefusal('Use either --request-approval or --apply.');
  if (apply && !approvalId) throw new RepairRefusal('--apply needs --approval <id>; ask for one with --request-approval.');
  if (approvalId && !apply) throw new RepairRefusal('--approval only goes with --apply');
  if (request && !operatorUser) throw new RepairRefusal('--request-approval needs --operator-user <username>');
  return { argv, approval: { requestApproval: request, approvalId, operatorUser } };
}

/** `argv` for the parsers that still ask who approved (services/ledger/*Args.ts): an apply or a request passes as an approved one. */
export function legacyArgv(argv: readonly string[], approval: PlainApproval): string[] {
  const writes = argv.includes('--apply');
  if (!writes && !approval.requestApproval) return [...argv];
  return [...argv, ...(writes ? [] : ['--apply']), '--approved-by', 'approval'];
}

/** What a script would write; the approval stands for exactly this. */
export interface PlainPlan<R> {
  script: string;
  /** Only the rows that would be written, with every value the approver answers for. */
  rows: readonly R[];
  show: (row: R) => RequestRow;
  /** Flags that change what is written. */
  options?: Readonly<Record<string, unknown>>;
}

/** Hash over the script, its options and its rows, whatever their order. */
export function plainPlanHash({ script, options = {}, rows }: Pick<PlainPlan<unknown>, 'script' | 'options' | 'rows'>): string {
  return createHash('sha256').update(canonicalJson([script, options, rows.map(canonicalJson).sort()])).digest('hex');
}

/**
 * For a script that measures again in the transaction that writes, instead of writing the rows of its plan:
 * throws REPAIR_APPROVAL_MISMATCH, which rolls the run back, when those rows are not the approved ones.
 */
export function assertApprovedRows<R>(approved: PlainPlan<R>, written: PlainPlan<R>): void {
  if (plainPlanHash(approved) === plainPlanHash(written)) return;
  throw new BusinessError('Daftar perbaikan berbeda dengan yang disetujui. Buat dry run baru dan minta persetujuan baru.', REPAIR_APPROVAL_MISMATCH);
}

/** With --request-approval: stores the request. Returns whether it did. */
export async function requestPlainApproval<R>(approval: PlainApproval, plan: PlainPlan<R>, log: (line: string) => void = console.log): Promise<boolean> {
  if (!approval.requestApproval) return false;
  if (plan.rows.length === 0) throw new RepairRefusal(`${plan.script} has nothing to write, so there is nothing to approve.`);
  await requestApproval(approval.operatorUser ?? '', {
    script: plan.script, action: 'run', planHash: plainPlanHash(plan), rowCount: plan.rows.length,
    summary: `${plan.rows.length} baris akan ditulis`, manifest: requestManifest(plan.rows.map(plan.show)),
  }, { now: new Date(), log });
  return true;
}

/**
 * Uses the approval up and runs `write` in one transaction: refused (REPAIR_APPROVAL_*) before anything is
 * written. A `write` that measures again passes its rows to assertApprovedRows. `approvedBy` names the approver and the memo, for the audit rows and the CSV.
 */
export async function withPlainApproval<R, T>(
  approval: PlainApproval, plan: PlainPlan<R>, write: (tx: Tx, approvedBy: string, permit: RepairPermit) => Promise<T>, timeout = 120_000,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const permit = await requireRepairApproval(tx, {
      script: plan.script, action: 'run', planHash: plainPlanHash(plan), approvalId: approval.approvalId ?? '',
    });
    return write(tx, `${permit.approvedBy} (${permit.memoNumber})`, permit);
  }, { timeout });
}

/** What a script prints when it stops: a refusal or a business rule as one line, anything else with its stack. */
export function repairErrorText(e: unknown): string {
  if (e instanceof RepairRefusal) return e.message;
  if (e instanceof BusinessError) return `${e.message}${e.code ? ` (${e.code})` : ''}`;
  return e instanceof Error ? e.stack ?? String(e) : String(e);
}

/** The `.catch` of an older script: prints repairErrorText and sets exit code 1. */
export function failRepairScript(e: unknown): void {
  console.error(repairErrorText(e));
  process.exitCode = 1;
}
