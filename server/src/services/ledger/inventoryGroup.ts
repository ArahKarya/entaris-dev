// The part of the chart an account sits in: the group of the account mapped to a role, and every
// account below the inventory groups, mapped or not (an unused 1.4.x is stock as much as 1.4.0).

import type { Prisma } from '@prisma/client';
import type { SystemAccountRole } from '../../types/systemAccounts';

type Tx = Prisma.TransactionClient;

const MAX_TREE_DEPTH = 12;

/** A group that also holds one of these is no dedicated inventory group (INVENTORY mapped straight under 1 or 1.1). */
const MIXED_INVENTORY_GROUP: readonly SystemAccountRole[] = ['CASH', 'EMPLOYEE_ADVANCE'];

/** The parent group of the account mapped to `role`, or null when none can be named. */
export async function mappedGroupId(tx: Tx, role: SystemAccountRole): Promise<string | null> {
  const mapping = await tx.systemAccountMapping.findFirst({
    where: { role },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: { account: { select: { parentId: true } } },
  });
  return mapping?.account.parentId ?? null;
}

/** Whether an account of one of the roles sits in the group. */
export async function groupHoldsRole(tx: Tx, groupId: string, roles: readonly SystemAccountRole[]): Promise<boolean> {
  const held = await tx.systemAccountMapping.findMany({ where: { role: { in: [...roles] } }, select: { accountId: true } });
  for (const m of held) if (await isInSubtree(tx, m.accountId, groupId)) return true;
  return false;
}

/** True when the account is `groupId` or sits anywhere below it in the chart. */
export async function isInSubtree(tx: Tx, accountId: string, groupId: string): Promise<boolean> {
  let current: string | null = accountId;
  for (let depth = 0; current && depth < MAX_TREE_DEPTH; depth++) {
    if (current === groupId) return true;
    const row: { parentId: string | null } | null = await tx.account.findUnique({ where: { id: current }, select: { parentId: true } });
    current = row?.parentId ?? null;
  }
  return false;
}

/** The ids of `root` and every account below it, from a parent map of the whole chart. */
export function subtreeIds(parentOf: ReadonlyMap<string, string | null>, root: string): Set<string> {
  const ids = new Set<string>();
  for (const id of parentOf.keys()) {
    let current: string | null = id;
    for (let depth = 0; current && depth < MAX_TREE_DEPTH; depth++) {
      if (current === root) {
        ids.add(id);
        break;
      }
      current = parentOf.get(current) ?? null;
    }
  }
  return ids;
}

/** Every account in the group of an account mapped to INVENTORY; a mixed group names none. */
export async function inventoryGroupAccountIds(tx: Tx): Promise<ReadonlySet<string>> {
  const mapped = await tx.systemAccountMapping.findMany({ where: { role: { in: ['INVENTORY'] } }, select: { account: { select: { parentId: true } } } });
  const groups = [...new Set(mapped.flatMap((m) => m.account?.parentId ?? []))];
  if (groups.length === 0) return new Set();
  const [chart, others] = await Promise.all([
    tx.account.findMany({ select: { id: true, parentId: true } }),
    tx.systemAccountMapping.findMany({ where: { role: { in: [...MIXED_INVENTORY_GROUP] } }, select: { accountId: true } }),
  ]);
  const parentOf = new Map(chart.map((a) => [a.id, a.parentId]));
  const trees = groups.map((id) => subtreeIds(parentOf, id)).filter((tree) => !others.some((o) => tree.has(o.accountId)));
  return new Set(trees.flatMap((tree) => [...tree]));
}
