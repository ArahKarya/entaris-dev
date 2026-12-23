import { describe, expect, it, vi } from 'vitest';
import { accountHolding, loadRoleTrail, reclassesFollowed, type RoleTrail } from '../roleAccountTrail';
import { ENFORCED_REGISTER_ROLES, REGISTER_ACCOUNT_ROLES } from '../accountGuard';
import { sourceKeys } from '../journalSource';

const at = (iso: string) => new Date(`${iso}T03:00:00.000Z`);
const step = (from: string, to: string, day: string) => ({ fromAccountId: from, toAccountId: to, createdAt: at(day), day });
const trail = (...steps: ReturnType<typeof step>[]): RoleTrail => ({ role: 'PROJECT_GUARANTEE', steps });

describe('accountHolding', () => {
  const abc = trail(step('A', 'B', '2026-03-01'), step('B', 'C', '2026-05-01'));

  it('stays on the stored account without a reclass', () => {
    expect(accountHolding(trail(), { accountId: 'A', postedAt: at('2026-01-10') })).toBe('A');
  });

  it('follows A -> B -> C for a document posted before both', () => {
    expect(accountHolding(abc, { accountId: 'A', postedAt: at('2026-01-10') })).toBe('C');
  });

  it('follows only the reclasses written after the document', () => {
    expect(accountHolding(abc, { accountId: 'B', postedAt: at('2026-04-01') })).toBe('C');
    expect(accountHolding(abc, { accountId: 'C', postedAt: at('2026-06-01') })).toBe('C');
    // Posted to the old account after the role left it: no later reclass took it along.
    expect(accountHolding(abc, { accountId: 'A', postedAt: at('2026-04-01') })).toBe('A');
  });

  it('counts a reclass written in the same millisecond as the document', () => {
    expect(accountHolding(abc, { accountId: 'A', postedAt: at('2026-03-01') })).toBe('C');
    expect(accountHolding(abc, { accountId: 'B', postedAt: at('2026-03-01') })).toBe('C');
  });

  it('comes back to A when the role returned there', () => {
    const back = trail(step('A', 'B', '2026-03-01'), step('B', 'A', '2026-05-01'));
    expect(accountHolding(back, { accountId: 'A', postedAt: at('2026-01-10') })).toBe('A');
    expect(accountHolding(back, { accountId: 'A', postedAt: at('2026-01-10') }, '2026-04-30')).toBe('B');
    expect(accountHolding(back, { accountId: 'A', postedAt: at('2026-06-01') })).toBe('A');
  });

  it('a sweep of the former account moves only what is still there', () => {
    const swept = trail(step('A', 'B', '2026-03-01'), step('B', 'C', '2026-05-01'), step('A', 'C', '2026-06-01'));
    expect(accountHolding(swept, { accountId: 'A', postedAt: at('2026-01-10') })).toBe('C');
    // Reached the former account between the remap and the sweep.
    expect(accountHolding(swept, { accountId: 'A', postedAt: at('2026-04-01') })).toBe('C');
    expect(accountHolding(swept, { accountId: 'A', postedAt: at('2026-04-01') }, '2026-05-31')).toBe('A');
  });

  it('asOf between two remaps gives the account of that day; the reclass day itself counts', () => {
    const doc = { accountId: 'A', postedAt: at('2026-01-10') };
    expect(accountHolding(abc, doc, '2026-02-28')).toBe('A');
    expect(accountHolding(abc, doc, '2026-03-01')).toBe('B');
    expect(accountHolding(abc, doc, '2026-04-30')).toBe('B');
    expect(accountHolding(abc, doc, '2026-05-01')).toBe('C');
  });

  it('ignores a reclass of an unrelated account', () => {
    expect(accountHolding(trail(step('X', 'Y', '2026-03-01')), { accountId: 'A', postedAt: at('2026-01-10') })).toBe('A');
  });
});

describe('reclassesFollowed', () => {
  it('keeps the reclasses that carried the document, and ends on the account accountHolding names', () => {
    const steps = trail(step('A', 'Z', '2026-01-05'), step('A', 'B', '2026-03-01'), step('X', 'Y', '2026-03-02'), step('A', 'B', '2026-04-01'), step('B', 'C', '2026-05-01'));
    const doc = { accountId: 'A', postedAt: at('2026-01-10') };
    const followed = reclassesFollowed(steps, doc);
    expect(followed.map((s) => [s.day, s.toAccountId])).toEqual([['2026-03-01', 'B'], ['2026-05-01', 'C']]);
    expect(accountHolding(steps, doc)).toBe('C');
    expect(reclassesFollowed(steps, { accountId: 'C', postedAt: at('2026-01-10') })).toEqual([]);
  });
});

describe('loadRoleTrail', () => {
  it('reads the active reclass journals in creation order, whichever role they name, with their WIB business day', async () => {
    const rows = [
      { sourceKey: sourceKeys.remap('AR', 'a', 'b', '2026-03-01', 1), createdAt: at('2026-03-01'), date: new Date('2026-02-28T17:00:00.000Z') },
      { sourceKey: 'REMAP:AR:broken', createdAt: at('2026-03-02'), date: at('2026-03-02') },
      { sourceKey: sourceKeys.remap('AP', 'c', 'd', '2026-03-03'), createdAt: at('2026-03-03'), date: at('2026-03-03') },
    ];
    const findMany = vi.fn().mockResolvedValue(rows);
    expect(await loadRoleTrail({ journalEntry: { findMany }, systemAccountRoleMove: { findMany: async () => [] } } as never, 'AR')).toEqual({
      role: 'AR',
      steps: [
        { fromAccountId: 'a', toAccountId: 'b', createdAt: at('2026-03-01'), day: '2026-03-01' },
        { fromAccountId: 'c', toAccountId: 'd', createdAt: at('2026-03-03'), day: '2026-03-03' },
      ],
    });
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: { sourceKey: { startsWith: 'REMAP:' }, status: { not: 'Cancelled' } },
      orderBy: [{ createdAt: 'asc' }, { entryNumber: 'asc' }],
    });
  });

  it('follows the reclass of the role that left a shared account last, for documents of both roles', async () => {
    // PROJECT_GUARANTEE left the shared account without its balance: no journal names it.
    const rows = [{ sourceKey: sourceKeys.remap('EMPLOYEE_ADVANCE', 'shared', 'f', '2026-05-01'), createdAt: at('2026-05-01'), date: at('2026-05-01') }];
    const departures = [{ role: 'PROJECT_GUARANTEE', fromAccountId: 'shared', movedAt: at('2026-03-01') }, { role: 'EMPLOYEE_ADVANCE', fromAccountId: 'shared', movedAt: at('2026-05-01') }];
    const db = { journalEntry: { findMany: vi.fn().mockResolvedValue(rows) }, systemAccountRoleMove: { findMany: async () => departures } } as never;
    for (const role of ['PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE'] as const) {
      const loaded = await loadRoleTrail(db, role);
      expect(accountHolding(loaded, { accountId: 'shared', postedAt: at('2026-01-10') }), role).toBe('f');
      expect(accountHolding(loaded, { accountId: 'shared', postedAt: at('2026-01-10') }, '2026-04-30'), role).toBe('shared');
      expect(accountHolding(loaded, { accountId: 'e', postedAt: at('2026-04-01') }), role).toBe('e');
      // Hand-made after PROJECT_GUARANTEE left: the move of the other role takes the whole balance.
      expect(accountHolding(loaded, { accountId: 'shared', postedAt: at('2026-04-01'), handMade: true }), role).toBe('f');
    }
  });

  it('leaves a hand-made journal written after the role left where it is at a sweep, but not at a later move', async () => {
    const remap = (from: string, to: string, day: string) => ({ sourceKey: sourceKeys.remap('EMPLOYEE_ADVANCE', from, to, day), createdAt: at(day), date: at(day) });
    const left = (fromAccountId: string, day: string) => ({ role: 'EMPLOYEE_ADVANCE', fromAccountId, movedAt: new Date(at(day).getTime() + 5) });
    // a -> b, sweep of a, back to a, then a -> c.
    const journals = [remap('a', 'b', '2026-03-01'), remap('a', 'b', '2026-05-01'), remap('b', 'a', '2026-07-01'), remap('a', 'c', '2026-09-01')];
    const departures = [left('a', '2026-03-01'), left('b', '2026-07-01'), left('a', '2026-09-01')];
    const loaded = await loadRoleTrail({ journalEntry: { findMany: async () => journals }, systemAccountRoleMove: { findMany: async () => departures } } as never, 'EMPLOYEE_ADVANCE');
    expect(loaded.steps.map((s) => s.leftAt)).toEqual([undefined, departures[0].movedAt, undefined, undefined]);

    const held = (day: string, handMade: boolean, asOf: string) => accountHolding(loaded, { accountId: 'a', postedAt: at(day), handMade }, asOf);
    expect([held('2026-04-01', true, '2026-06-30'), held('2026-04-01', false, '2026-06-30')]).toEqual(['a', 'b']);
    expect(held('2026-01-10', true, '2026-06-30')).toBe('b');
    expect(held('2026-04-01', true, '2026-12-31')).toBe('c');
  });
});

describe('register account roles', () => {
  it('names the five register roles; the enforced ones are a subset', () => {
    expect([...REGISTER_ACCOUNT_ROLES].sort()).toEqual([
      'ACCUM_DEPRECIATION', 'EMPLOYEE_ADVANCE', 'EMPLOYEE_REIMBURSE_PAYABLE', 'FIXED_ASSET', 'PROJECT_GUARANTEE',
    ]);
    expect(ENFORCED_REGISTER_ROLES.filter((r) => !REGISTER_ACCOUNT_ROLES.includes(r))).toEqual([]);
  });
});
