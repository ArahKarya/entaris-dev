import { approveRepairRequest } from '../../services/repair/repairApprovalRequests';
import type { Tx } from './routeHarness';

/** Id of the request a script's `--request-approval` printed. */
export function approvalIdIn(text: string): string {
  const id = /Approval ([0-9a-f-]{36}): /.exec(text)?.[1];
  if (!id) throw new Error(`no approval request in the output:\n${text}`);
  return id;
}

/** Approves the request a script printed, as the Super Admin `userId`, at the fixture's `now`. Returns its id. */
export async function approvePrinted(db: Pick<Tx, '$queryRaw' | 'user' | 'role' | 'repairApproval'>, text: string, input: { userId: string; memoNumber: string; now: Date }): Promise<string> {
  const id = approvalIdIn(text);
  await approveRepairRequest(db as Tx, { id, actor: { userId: input.userId }, memoNumber: input.memoNumber, now: input.now });
  return id;
}
