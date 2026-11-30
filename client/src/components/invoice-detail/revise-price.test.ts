import { describe, it, expect } from 'vitest';
import { buildReviseLines, initialReviseForm, previewChanged, setReviseField, type ReviseSourceLine } from './revise-price';

const lines: ReviseSourceLine[] = [
  { id: 'a', rate: '6000', discount: '0', taxPct: '0', pphPct: '0', potonganItem: '0' },
  { id: 'b', rate: 2500, discount: 5, taxPct: 11, pphPct: 0, potonganItem: null },
  { id: 'freight', rate: '150000', isLandedCost: true },
];

describe('revise price form', () => {
  it('prefills the stored terms of revisable lines only (a landed-cost line cannot be revised)', () => {
    const form = initialReviseForm(lines);
    expect(Object.keys(form)).toEqual(['a', 'b']);
    expect(form.b).toEqual({ rate: '2500', discount: '5', taxPct: '11', pphPct: '0', potonganItem: '0' });
  });

  it('sends nothing while no term changed', () => {
    expect(buildReviseLines(lines, initialReviseForm(lines))).toEqual({ ok: true, lines: [] });
  });

  it('sends the changed lines: the price always, the other terms only when changed', () => {
    let form = initialReviseForm(lines);
    form = setReviseField(form, 'a', 'rate', '6500');
    form = setReviseField(form, 'b', 'taxPct', '12');
    expect(buildReviseLines(lines, form)).toEqual({
      ok: true,
      lines: [{ itemId: 'a', newRate: 6500 }, { itemId: 'b', newRate: 2500, taxPct: 12 }],
    });
  });

  it('copies the form instead of changing it', () => {
    const form = initialReviseForm(lines);
    const next = setReviseField(form, 'a', 'potonganItem', '1000');
    expect(form.a.potonganItem).toBe('0');
    expect(next.a.potonganItem).toBe('1000');
    expect(setReviseField(form, 'freight', 'rate', '1')).toBe(form);
  });

  it('refuses empty, negative and above-100% values per line', () => {
    let form = initialReviseForm(lines);
    form = setReviseField(form, 'a', 'rate', '');
    form = setReviseField(form, 'b', 'discount', '101');
    expect(buildReviseLines(lines, form)).toEqual({ ok: false, invalidLineIds: ['a', 'b'] });
    expect(buildReviseLines(lines, setReviseField(initialReviseForm(lines), 'a', 'potonganItem', '-1'))).toEqual({ ok: false, invalidLineIds: ['a'] });
  });
});

describe('previewChanged (owner decision #14)', () => {
  it('accepts up to Rp 0,01 and flags more, or a missing stored preview', () => {
    expect(previewChanged(500000, '500000.00')).toBe(false);
    expect(previewChanged(500000, '500000.01')).toBe(false);
    expect(previewChanged(500000, '500000.02')).toBe(true);
    expect(previewChanged(undefined, '0.00')).toBe(true);
  });
});
