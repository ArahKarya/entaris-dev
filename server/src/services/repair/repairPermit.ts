// The approval every data repair needs (rule 23): a repair_approvals row for exactly this list, approved by a
// Super Admin in person and used once. The hash of the list comes from repairApproval.ts.
import type { Prisma } from '@prisma/client';
import { pendingLane } from '../step12Pending';

export type RepairAction = 'run' | 'undo' | 'close';

export interface RepairPermitInput {
  script: string;
  action: RepairAction;
  planHash: string;
  approvalId: string;
}

/** Throws unless the approval is valid for this list, then marks it used. */
export async function requireRepairApproval(_tx: Prisma.TransactionClient, _input: RepairPermitInput): Promise<{ memoNumber: string; approvedBy: string }> {
  return pendingLane('requireRepairApproval', 'L3');
}
