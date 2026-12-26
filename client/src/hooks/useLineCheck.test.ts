import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/i18n';
import { useLineCheck } from './useLineCheck';

interface Line { item: string; qty: number }
const rule = {
  isBlank: (l: Line) => !l.item && !(l.qty > 0),
  missing: (l: Line) => [!l.item && 'item', !(l.qty > 0) && 'qty'] as const,
  labels: { item: 'Barang', qty: 'Qty' },
};
const show = (lines: Line[], section?: string) =>
  renderHook(({ lines }) => useLineCheck<Line, 'item' | 'qty'>(lines, { ...rule, section }), { initialProps: { lines } });

describe('useLineCheck', () => {
  it('skips only blank lines, and says nothing before a save', () => {
    const { result } = show([{ item: 'a', qty: 1 }, { item: '', qty: 0 }]);
    expect(result.current.filled).toEqual([{ item: 'a', qty: 1 }]);
    let refused = true;
    act(() => { refused = result.current.refuses(); });
    expect(refused).toBe(false);
    expect(result.current.messages).toEqual([]);
  });

  it('refuses an incomplete line, names its number and what is missing, and forgets it once complete', () => {
    const { result, rerender } = show([{ item: 'a', qty: 1 }, { item: '', qty: 0 }, { item: 'b', qty: 0 }, { item: '', qty: 4 }]);
    expect(result.current.isMissing(2, 'qty')).toBe(false);
    act(() => { expect(result.current.refuses()).toBe(true); });
    expect(result.current.messages).toEqual(['Baris 3: isi Qty.', 'Baris 4: isi Barang.']);
    expect(result.current.isMissing(2, 'qty')).toBe(true);
    expect(result.current.errorOf(2, 'item')).toBeUndefined();
    rerender({ lines: [{ item: 'a', qty: 1 }, { item: 'b', qty: 2 }] });
    expect(result.current.messages).toEqual([]);
    rerender({ lines: [{ item: 'a', qty: 1 }, { item: 'b', qty: 0 }] });
    expect(result.current.messages).toEqual([]); // marked again only by the next save
  });

  it('names the list in a form with more than one', () => {
    const { result } = show([{ item: 'a', qty: 0 }], 'Bahan Baku');
    act(() => { result.current.refuses(); });
    expect(result.current.messages).toEqual(['Bahan Baku, baris 1: isi Qty.']);
  });
});
