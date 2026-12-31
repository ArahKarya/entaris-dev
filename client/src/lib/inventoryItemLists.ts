import type { QueryClient } from '@tanstack/react-query';
import api from '@/lib/api';

/** The most items the server gives in one answer. */
const ITEM_PAGE_SIZE = 200;

/**
 * Reads every cached item list again after the item master changed. The forms keep their own lists
 * (['inventory-items-active'], ['inventory-items-po'], ...), which a refresh of ['inventory-items'] misses.
 */
export const refreshItemLists = (queryClient: QueryClient): Promise<void> =>
  queryClient.invalidateQueries({ predicate: ({ queryKey }) => String(queryKey[0]).startsWith('inventory-items') });

/** The items a document line may choose: active ones, plus the one it already has. */
export const itemsForLine = <T extends { value: string; isActive: boolean }>(options: T[], currentId: string): T[] =>
  options.filter((o) => o.isActive || o.value === currentId);

/** Every item of one owner, page by page: 'own' for our own goods, or the Customer who consigned them. */
export async function fetchItemsOf<T>(ownerId: string, page = 1): Promise<T[]> {
  const { data } = await api.get('/inventory/items', { params: { ownerId, page, limit: ITEM_PAGE_SIZE } });
  const rows = (data.data ?? data) as T[];
  if (rows.length === 0 || page * ITEM_PAGE_SIZE >= (data.total ?? 0)) return rows;
  return [...rows, ...await fetchItemsOf<T>(ownerId, page + 1)];
}

/** Query of the active items a sales or purchase document may name: our own goods, all pages. Goods of a Customer are refused there. */
export const ownActiveItems = <T extends { isActive?: boolean }>() => ({
  queryKey: ['inventory-items-own'],
  queryFn: async (): Promise<T[]> => (await fetchItemsOf<T>('own')).filter((i) => i.isActive !== false),
});
