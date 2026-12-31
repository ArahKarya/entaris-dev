import { beforeEach, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { fetchItemsOf } from './inventoryItemLists';

beforeEach(() => { get.mockReset(); });

it('reads every page of the items of one owner', async () => {
  const all = Array.from({ length: 450 }, (_, i) => ({ id: `i${i}` }));
  get.mockImplementation(async (_url: string, { params }: { params: { page: number; limit: number } }) => ({
    data: { data: all.slice((params.page - 1) * params.limit, params.page * params.limit), total: all.length },
  }));
  expect(await fetchItemsOf('own')).toEqual(all);
  expect(get.mock.calls.map(([, c]) => c.params)).toEqual([1, 2, 3].map((page) => ({ ownerId: 'own', page, limit: 200 })));
});

it('one page is read once', async () => {
  get.mockResolvedValue({ data: { data: [{ id: 'a' }], total: 1 } });
  expect(await fetchItemsOf('cust-x')).toEqual([{ id: 'a' }]);
  expect(get).toHaveBeenCalledOnce();
});
