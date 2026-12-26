// Where an account stands in a report tree when it has no usable parent. Presentation only: the
// stored parentId, the report group and every total stay as they are; a loose account is only shown
// under the group its number belongs to, so a group's subtotal holds what is listed with it
// (5.12 and 6.41 exist without a parent on databases where the loose SQL ran before the seed).

interface PlacedAccount {
  id: string;
  accountNumber: string;
  rootType: string;
  parentId: string | null;
  isGroup: boolean;
}

/** "5.12.1" -> ["5.12", "5"]: nearest first. */
function numberAncestors(accountNumber: string): string[] {
  const parts = accountNumber.split('.');
  return parts.slice(1).map((_, i) => parts.slice(0, parts.length - 1 - i).join('.'));
}

/** True when `candidate` and everything above it is of `rootType` and `id` is not among them. */
function mayHoldUnder<T extends PlacedAccount>(id: string, rootType: string, candidate: T, byId: ReadonlyMap<string, T>, parentOf: ReadonlyMap<string, string | null>): boolean {
  const seen = new Set<string>([id]);
  let node: T | undefined = candidate;
  while (node) {
    if (seen.has(node.id) || node.rootType !== rootType) return false;
    seen.add(node.id);
    const parentId = parentOf.get(node.id);
    node = parentId ? byId.get(parentId) : undefined;
  }
  return true;
}

/**
 * The accounts with a parentId for display. An account without a parent, or whose parent is not in
 * `accounts`, goes under the group of the same root type with the longest number above its own
 * (5.12 -> 5). Without such a group it keeps its parentId. Returns copies, in the given order.
 */
export function placeLooseAccounts<T extends PlacedAccount>(accounts: readonly T[]): T[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const byNumber = new Map(accounts.filter((a) => a.isGroup).map((a) => [a.accountNumber, a]));
  const parentOf = new Map<string, string | null>(accounts.map((a) => [a.id, a.parentId]));
  for (const a of accounts) {
    if (a.parentId && byId.has(a.parentId)) continue;
    const group = numberAncestors(a.accountNumber)
      .map((n) => byNumber.get(n))
      .find((g) => g !== undefined && mayHoldUnder(a.id, a.rootType, g, byId, parentOf));
    if (group) parentOf.set(a.id, group.id);
  }
  return accounts.map((a) => ({ ...a, parentId: parentOf.get(a.id) ?? null }));
}
