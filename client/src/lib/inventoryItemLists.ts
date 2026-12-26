import type { QueryClient } from '@tanstack/react-query';

/**
 * Reads every cached item list again after the item master changed. The forms keep their own lists
 * (['inventory-items-active'], ['inventory-items-po'], ...), which a refresh of ['inventory-items'] misses.
 */
export const refreshItemLists = (queryClient: QueryClient): Promise<void> =>
  queryClient.invalidateQueries({ predicate: ({ queryKey }) => String(queryKey[0]).startsWith('inventory-items') });

/** The items a document line may choose: active ones, plus the one it already has. */
export const itemsForLine = <T extends { value: string; isActive: boolean }>(options: T[], currentId: string): T[] =>
  options.filter((o) => o.isActive || o.value === currentId);
