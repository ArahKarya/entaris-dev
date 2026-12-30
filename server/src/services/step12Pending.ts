/**
 * Placeholder body of a step 12 function whose lane has not filled it yet. Only for functions nothing calls
 * before that lane; one that is called earlier does nothing instead. Deleted with its last use.
 */
export function pendingLane(name: string, lane: string): never {
  throw new Error(`${name} is not built yet (step 12, lane ${lane})`);
}
