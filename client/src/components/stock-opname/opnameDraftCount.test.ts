import { describe, expect, it } from 'vitest';
import {
  askRecount, draftPatch, keepUnsavedCount, mergeDraft, needsChoice, openDraft, typeCount, type OpnameDraft, type OpnameDraftLine,
} from './opnameDraftCount';

const line = (itemId: string, actualStock: number, expectedSystemStock: number): OpnameDraftLine => ({
  itemId, code: itemId, name: itemId, unit: 'Kg', actualStock, expectedSystemStock, systemStock: expectedSystemStock, recheckedAt: null, notes: null, diubahOleh: 'Andi',
});
const draft = (versi: number, items: OpnameDraftLine[], over: Partial<OpnameDraft> = {}): OpnameDraft => ({
  id: 'd', draftNumber: 'DSO-1', date: '2626-03-31T00:00:00.000Z', status: 'Draft', versi, notes: null, lastError: null, postedOpnameId: null,
  warehouse: { id: 'w', code: 'W', name: 'W' }, createdBy: 'Andi', updatedBy: null, updatedAt: '', lewatAira: false, items, ...over,
});
const values = (state: ReturnType<typeof openDraft>) => Object.fromEntries(Object.entries(state.entries).map(([id, e]) => [id, e.value]));

describe('a stock count draft being edited', () => {
  const opened = openDraft(draft(3, [line('a', 990, 1000), line('b', 5, 5)]));

  it('sends nothing when nothing changed, and only the lines that did', () => {
    expect(draftPatch(opened)).toBeNull();
    // The same count typed again on the same stock is no change either.
    expect(draftPatch(typeCount(opened, 'a', '990', 1000))).toBeNull();
    const edited = typeCount(typeCount(typeCount(opened, 'a', '980', 1000), 'b', '', 5), 'c', '0', 7);
    expect(draftPatch(edited)).toEqual({
      versi: 3, items: [{ itemId: 'a', actualStock: 980, expectedSystemStock: 1000 }, { itemId: 'c', actualStock: 0, expectedSystemStock: 7 }], hapusItemIds: ['b'],
    });
    expect(draftPatch({ ...opened, date: '2626-04-01', notes: 'pagi' })).toEqual({ versi: 3, date: '2626-04-01', notes: 'pagi' });
  });

  it('a moved line waits for a choice, also while its new count is not typed yet', () => {
    const { a } = opened.entries;
    expect([needsChoice(a, 1000), needsChoice(a, 1050), needsChoice(undefined, 5)]).toEqual([false, true, false]);
    const asked = askRecount(opened, 'a');
    expect(asked.entries.a.value).toBe('');
    // Saving now neither removes the line nor takes the old count as checked.
    expect(draftPatch(asked)).toBeNull();
    const cleared = typeCount(typeCount(asked, 'a', '9', 1050), 'a', '', 1050);
    expect([needsChoice(cleared.entries.a, 1050), draftPatch(cleared)]).toEqual([true, null]);
    const counted = typeCount(asked, 'a', '1040', 1050);
    expect(needsChoice(counted.entries.a, 1050)).toBe(false);
    expect(draftPatch(counted)?.items).toEqual([{ itemId: 'a', actualStock: 1040, expectedSystemStock: 1050 }]);
  });

  it('a count that is not saved yet is kept on the screen, a saved one by the server', () => {
    const typed = typeCount(opened, 'c', '7', 7);
    expect(keepUnsavedCount(askRecount(typed, 'c'), 'c', 9)?.entries.c).toEqual({ value: '7', seen: 9 });
    expect(keepUnsavedCount(opened, 'a', 1050)).toBeNull();
    expect(draftPatch(askRecount(typed, 'c'))?.items).toEqual([{ itemId: 'c', actualStock: 7, expectedSystemStock: 7 }]);
  });

  it('takes in what others changed and keeps what the user typed', () => {
    const mine = { ...typeCount(typeCount(opened, 'a', '980', 1000), 'c', '7', 7), notes: 'pagi' };
    const merged = mergeDraft(mine, draft(5, [line('a', 970, 1000), line('b', 6, 5), line('d', 2, 2)], { date: '2626-04-01T00:00:00.000Z', notes: 'lain' }), true);
    expect(values(merged)).toEqual({ a: '980', b: '6', c: '7', d: '2' });
    expect([merged.date, merged.notes, merged.conflicts]).toEqual(['2626-04-01', 'pagi', ['a']]);
    expect(draftPatch(merged)).toMatchObject({ versi: 5, items: [{ itemId: 'a', actualStock: 980 }, { itemId: 'c', actualStock: 7 }] });
    // Saving it settles the conflict; so does typing again.
    expect(mergeDraft(merged, draft(6, [line('a', 980, 1000)]), false).conflicts).toEqual([]);
    expect(typeCount(merged, 'a', '975', 1000).conflicts).toEqual([]);
  });

  it('a count typed while the save was running is not a conflict and stays', () => {
    const during = typeCount(opened, 'a', '9801', 1000);
    const merged = mergeDraft(during, draft(4, [line('a', 980, 1000), line('b', 5, 5)]), false);
    expect([merged.entries.a.value, merged.conflicts]).toEqual(['9801', []]);
  });
});
