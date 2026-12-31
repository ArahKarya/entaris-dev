// The accepted differences of the year-close checks only go down (rule 40): when the month lock moves
// forward and when a year closes, each one is lowered to what is left of it, and removed at 0. So a difference
// of 10 that fell to 4 blocks again at 9. Raising one takes a memo (closeBaselineAccept.ts).

import type { Prisma } from '@prisma/client';
import { startOfBusinessDay } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { fiscalYearOn } from '../utils/periodGuard';
import { currentBaselineAmounts } from './repair/baselineAmounts';
import { BASELINE_ENTITY, applyBaselineChange, loweringOf, type BaselineChange } from './repair/baselinePrune';

type Tx = Prisma.TransactionClient;

export interface RatchetInput {
  /** The day the lock moves to, or the last day of the year that closes. */
  endDay: string;
  trigger: 'LOCK' | 'CLOSE';
  /** Who moves the lock or closes the year, for the audit rows; a Super Admin of the books when left out. */
  userId?: string;
}

async function auditUser(tx: Tx): Promise<string> {
  const roles = await tx.role.findMany({ where: { isSuperAdmin: true }, select: { key: true } });
  const user = await tx.user.findFirst({ where: { role: { in: roles.map((r) => r.key) }, isActive: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  if (!user) throw new BusinessError('Belum ada Super Admin aktif untuk mencatat selisih yang turun.');
  return user.id;
}

const auditRow = ({ row, to }: BaselineChange, { endDay, trigger }: RatchetInput, userId: string): Prisma.AuditLogCreateManyInput => ({
  userId, action: to === null ? 'remove' : 'lower', entityType: BASELINE_ENTITY, entityId: `${row.checkId}/${row.itemKey}`,
  oldValues: { ...row }, newValues: { amount: to ?? '0.00', trigger, endDay },
});

/**
 * Lowers the accepted differences of the year of `endDay` and those without a year; the latter only to the
 * most any open year still needs, so locking January never takes away what the close of last year rests on.
 * One that grew or changed sign stays, and blocks. Call it in the transaction of the lock or the close, before the year is marked closed, so
 * that it rolls back with them.
 */
export async function ratchetBaselineInTx(tx: Tx, input: RatchetInput): Promise<void> {
  await tx.$queryRaw`SELECT item_key FROM close_check_baselines ORDER BY check_id, item_key FOR UPDATE`;
  if ((await tx.closeCheckBaseline.count()) === 0) return;
  const year = await fiscalYearOn(tx, startOfBusinessDay(input.endDay));
  if (!year || year.isClosed) return;
  const changes = (await currentBaselineAmounts(tx, { yearId: year.id })).flatMap(loweringOf);
  if (changes.length === 0) return;
  const userId = input.userId ?? (await auditUser(tx));
  for (const change of changes) await applyBaselineChange(tx, change);
  await tx.auditLog.createMany({ data: changes.map((change) => auditRow(change, input, userId)) });
}
