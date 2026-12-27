/** PPh of Sales Order lines a request does not name: kept from the stored lines, never dropped silently. */
import { describe, expect, it } from 'vitest';
import { resolveLinePph, SALES_ORDER_PPH_UNCLEAR } from '../salesOrderPph';

const goods = (id: string, pphPct?: number | null, itemName = 'Beras') => ({ inventoryItemId: id, itemName, pphPct });
const misc = (itemName: string, pphPct?: number | null) => ({ inventoryItemId: null, itemName, pphPct });
const rates = (...args: Parameters<typeof resolveLinePph>) => resolveLinePph(...args).map((l) => l.pphPct);

describe('resolveLinePph', () => {
  it('takes the rate sent, 0 included', () => {
    expect(rates([goods('a', 0), goods('b', 1.5)], [goods('a', 2), goods('b', 2)])).toEqual([0, 1.5]);
  });

  it('keeps the rate of the stored line of the same item, also when the lines are reordered', () => {
    expect(rates([misc('  ongkos KIRIM '), goods('a')], [goods('a', 0.25), misc('Ongkos kirim', 2)])).toEqual([2, 0.25]);
    expect(rates([goods('a', null)], [goods('a', 2)])).toEqual([2]);
  });

  it('matches a line by name when one side has no stock item', () => {
    expect(rates([goods('a')], [misc('Beras', 2)])).toEqual([2]);
  });

  it('gives a new line 0 while the lines with PPh are still there', () => {
    expect(rates([goods('a'), goods('b')], [goods('a', 2)])).toEqual([2, 0]);
  });

  it('gives 0 when there is nothing to keep', () => {
    expect(rates([goods('a')], [])).toEqual([0]);
    expect(rates([goods('b', undefined, 'Gula')], [goods('a', 0)])).toEqual([0]);
  });

  it('lets a line with PPh be removed', () => {
    expect(rates([goods('b', undefined, 'Gula')], [goods('a', 2), goods('b', 0, 'Gula')])).toEqual([0]);
  });

  it('refuses to guess between lines of one item with different rates', () => {
    expect(() => rates([goods('a')], [goods('a', 2), goods('a', 0)])).toThrow(expect.objectContaining({ code: SALES_ORDER_PPH_UNCLEAR }));
    expect(rates([goods('a')], [goods('a', 2), goods('a', 2)])).toEqual([2]);
  });

  it('refuses a line that takes the place of one with PPh without saying its rate', () => {
    expect(() => rates([misc('Ongkos kirim Jakarta')], [misc('Ongkos kirim', 2)])).toThrow(expect.objectContaining({ code: SALES_ORDER_PPH_UNCLEAR }));
    expect(rates([misc('Ongkos kirim Jakarta', 0)], [misc('Ongkos kirim', 2)])).toEqual([0]);
  });
});
