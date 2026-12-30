import { describe, expect, it } from 'vitest';
import { buildSubmitLines } from './opnameCount';
import { draftPatch, mergeDraft, openDraft, typeReason, type OpnameDraft } from './opnameDraftCount';
import { aboveLimit, missingReasons, type OpnameLimit, type OpnameLimits } from './opnameLimit';

const limit = (itemId: string, limitQty: number): OpnameLimit => ({ itemId, ratePct: 6, basis: 'ITEM', runCount: 14, takenQty: 0, limitQty });
const LIMITS: OpnameLimits = { months: 12, reasonMin: 10, byItem: { a: limit('a', 600), b: limit('b', 0.3) } };
const row = (itemId: string, systemStock: number) => ({ itemId, code: itemId, name: itemId.toUpperCase(), unit: 'Kg', systemStock });
const rows = [row('a', 10_000), row('b', 1), row('c', 100)];

describe('normal limit of a count line', () => {
  it('is what the difference has above it, both ways, without float dust', () => {
    expect([aboveLimit(-900, LIMITS.byItem.a), aboveLimit(800, LIMITS.byItem.a), aboveLimit(-600, LIMITS.byItem.a), aboveLimit(-2, undefined)]).toEqual([300, 200, 0, 2]);
    expect(aboveLimit(0.7 - 1, LIMITS.byItem.b)).toBe(0);
  });

  it('asks a reason only for counted lines above it, and leaves unknown limits to the server', () => {
    const counts = { a: '9100', b: '1', c: '98' };
    expect(missingReasons(rows, counts, LIMITS, () => '').map((r) => r.itemId).sort()).toEqual(['a', 'c']);
    expect(missingReasons(rows, counts, LIMITS, (id) => (id === 'a' ? 'Karung rusak bocor' : '         x ')).map((r) => r.itemId)).toEqual(['c']);
    expect(missingReasons(rows, counts, undefined, () => '')).toEqual([]);
    expect(buildSubmitLines(rows, { a: '9100', c: '98' }, { a: ' Karung rusak ', c: ' ' })).toEqual([
      { itemId: 'a', actualStock: 9100, expectedSystemStock: 10_000, reason: 'Karung rusak' }, { itemId: 'c', actualStock: 98, expectedSystemStock: 100 },
    ]);
  });
});

describe('reason of a draft line', () => {
  const draft = (reason: string | null, versi = 1): OpnameDraft => ({
    id: 'd', draftNumber: 'DSO-1', date: '2626-03-31', status: 'Draft', versi, notes: null, lastError: null, postedOpnameId: null,
    warehouse: { id: 'w', code: 'W', name: 'W' }, createdBy: null, updatedBy: null, updatedAt: '2626-03-31', lewatAira: false,
    items: [{ itemId: 'a', code: 'A', name: 'A', unit: 'Kg', actualStock: 9100, expectedSystemStock: 10_000, systemStock: 10_000, recheckedAt: null, notes: null, reason, diubahOleh: null }],
  });

  it('is sent only when it changed, and stays through a change of somebody else', () => {
    const open = openDraft(draft('Karung rusak'));
    expect(draftPatch(open)).toBeNull();
    const typed = typeReason(open, 'a', 'Tumpah saat bongkar');
    expect(draftPatch(typed)).toEqual({ versi: 1, items: [{ itemId: 'a', actualStock: 9100, expectedSystemStock: 10_000, reason: 'Tumpah saat bongkar' }] });
    expect(draftPatch(typeReason(open, 'a', ' '))!.items![0].reason).toBeNull();
    expect(draftPatch(mergeDraft(typed, draft('Karung rusak', 2), true))).toMatchObject({ versi: 2, items: [{ reason: 'Tumpah saat bongkar' }] });
    expect(draftPatch(mergeDraft(typed, draft('Tumpah saat bongkar', 2), false))).toBeNull();
  });
});
