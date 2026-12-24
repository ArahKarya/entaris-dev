import { describe, it, expect, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { rankHits } from '../globalSearch';

const group = (type: string, count: number) =>
  Array.from({ length: count }, (_, i) => {
    const number = `${type}-${i + 1}`;
    return { number, hit: { type, id: number, title: number, subtitle: null, url: `/${type}`, cancelled: false } };
  });

const ids = (groups: ReturnType<typeof group>[], q: string, limit: number) => rankHits(groups, q, limit).map((h) => h.id);

describe('rankHits', () => {
  it('shares the limit and gives what a small group leaves to the others', () => {
    expect(ids([group('a', 10), group('b', 1), group('c', 10)], 'x', 8))
      .toEqual(['a-1', 'a-2', 'a-3', 'a-4', 'b-1', 'c-1', 'c-2', 'c-3']);
  });

  it('returns every row when they all fit, and none for no groups', () => {
    expect(ids([group('a', 2), [], group('b', 1)], 'x', 10)).toEqual(['a-1', 'a-2', 'b-1']);
    expect(ids([], 'x', 10)).toEqual([]);
  });

  it('puts the row with exactly the searched number first, from any group and in any letter case', () => {
    expect(ids([group('a', 10), group('B', 5)], 'b-5', 3)).toEqual(['B-5', 'a-1', 'B-1']);
    expect(ids([group('a', 10), group('B', 5)], 'b-5', 1)).toEqual(['B-5']);
  });

  it('gives the first groups a row when there are more groups than rows', () => {
    expect(ids([group('a', 2), group('b', 2), group('c', 2)], 'x', 2)).toEqual(['a-1', 'b-1']);
  });
});
