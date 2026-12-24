import { describe, expect, it } from 'vitest';
import { splitOutputExcess } from '../../production/productionAudit';
import type { ItemValueRow } from '../../../utils/weightedAverageReplay';
import { parseValueCorrections } from '../inventoryValueCorrection';
import { auditKeys } from '../inventoryValueFindings';
import { correctionInStock, settledParts, withSettlements, type ValueStep } from '../inventoryValuePortion';

const HEADER = 'script,key,document,amount,accounts,origin_fy,decision';

describe('plan file of the inventory value corrections', () => {
  it('reads the decided lines only, as a spreadsheet saves them', () => {
    const { corrections, skipped } = parseValueCorrections([
      HEADER, "s,OUT-1-a,BRS,'-5000000.00,5.12,2027,apply", 's,b,BRS,"2500,50",3.2,2026, Counter: 6.38 ', 's,c,BRS,,,,', 's,d,BRS,-1,5.12,2027,SKIP',
      's,e,BRS,-2,5.12,2027,apply instead-of:-1000000', 's,f,BRS,-2,5.12,2027,counter:6.38 instead-of:none',
    ].join('\n'));
    expect(corrections.map((l) => [l.key, l.amount.toFixed(2), l.accountNumber, l.counterChosen, l.originFiscalYear, l.insteadOf])).toEqual([
      ['OUT-1-a', '-5000000.00', '5.12', false, '2027', ''], ['b', '2500.50', '6.38', true, '2026', ''],
      ['e', '-2.00', '5.12', false, '2027', '-1000000.00'], ['f', '-2.00', '6.38', true, '2027', 'none'],
    ]);
    expect(skipped.map((l) => l.key)).toEqual(['d']);
  });

  it('refuses the file with every line it cannot read', () => {
    const file = [HEADER, 's,a,BRS,-1.000.000,5.12,2027,apply', 's,b:c,BRS,1,5.12,2027,apply', 's,d,BRS,0,5.12,2027,apply', 's,e,BRS,1,,2027,apply', 's,f,BRS,1,5.12,2027,ya', 's,g,BRS,1,5.12,2027,apply', 's,g,BRS,1,5.12,2027,apply'].join('\n');
    expect(() => parseValueCorrections(file)).toThrow(/line 2: amount .*line 3: key .*line 4: amount .*line 5: document .*line 6: decision "ya".*key g is given twice/);
    expect(() => parseValueCorrections('key,amount\na,1')).toThrow('lacks the columns: document, accounts, origin_fy, decision');
  });

  it('takes the findings of one section and cause from the audit CSV', () => {
    const csv = 'section,cause,key\nopening-stock-dupes,first-opening,m1\nopening-stock-dupes,repeated-opening,m2\nopname-revaluation,repeated-opening,m3';
    expect(auditKeys(csv, 'opening-stock-dupes', 'repeated-opening')).toEqual(['m2']);
    expect(() => auditKeys('a,b\n1,2', 's', 'c')).toThrow('lacks the columns: section, cause, key');
  });
});

describe('part of an error still in stock', () => {
  const row = (id: string, movementType: ItemValueRow['movementType'], quantity: number, valueDelta: number, s: number, more: Partial<ItemValueRow> = {}): ItemValueRow =>
    ({ id, movementNumber: `SM-${s}`, movementType, quantity, valueDelta, createdAt: new Date(1_000 * s), referenceType: null, ...more });
  const at = (id: string, valueDelta: number): ValueStep => (all) => all.map((r) => (r.id === id ? { ...r, valueDelta } : r));
  const without = (id: string): ValueStep => (all) => all.filter((r) => r.id !== id);
  const read = (rows: ItemValueRow[], step: ValueStep, stock: number, earlier: ValueStep[] = []) => {
    const p = correctionInStock(rows, earlier, step, stock);
    return p && [p.amount.toFixed(2), p.explained];
  };
  const rows = [row('in', 'In', 1_000, 12_000_000, 1), row('out', 'Out', 400, -4_800_000, 2)];

  it('is the stock on hand times the difference per unit, and says when the history does not explain the stock', () => {
    expect([600, 900, 0].map((stock) => read(rows, at('in', 10_000_000), stock))).toEqual([['-1200000.00', true], ['-1800000.00', false], ['0.00', true]]);
  });

  it('is unknown when the replay ends without stock, or prices goods nothing gave a cost', () => {
    expect(read([rows[1]], (all) => all, 600)).toBeNull();
    expect(read([row('a', 'In', 100, 1_000, 1), row('b', 'Out', 50, -500, 2), row('c', 'In', 100, 1_500, 3)], without('a'), 150)).toBeNull();
  });

  // 1.000 at 9.500, 5.000 sold, then 10.000 at 10.000 that should have cost 9.500: 6.000 are left of them.
  const short = [row('buy', 'In', 1_000, 9_500_000, 1), row('sell', 'Out', 5_000, -47_500_000, 2)];
  it.each([
    ['a settlement row', [row('run', 'In', 10_000, 100_000_000, 3, { settlesNegative: true }), row('settle', 'Revaluation', 0, -2_000_000, 4, { negativeSettle: true })]],
    ['the valuation baseline, for rows older than the settlement', [row('run', 'In', 10_000, 100_000_000, 3), row('base', 'Revaluation', 0, -2_000_000, 4, { referenceType: 'ValuationBaseline' })]],
  ])('does not count what covered goods sold before they came in: %s', (_name, after) => {
    expect(read([...short, ...after], at('run', 95_000_000), 6_000)).toEqual(['-3000000.00', true]);
    // Sold again after it: the rest keeps its share.
    expect(read([...short, ...after, row('sell2', 'Out', 3_000, -30_000_000, 5)], at('run', 95_000_000), 3_000)).toEqual(['-1500000.00', true]);
  });

  // 10.000 at 10.000 that should have cost 9.500; 1.000 owed at 9.000 are settled at 10.000, then half of the stock is sold.
  it.each([
    ['with a value row', 9_000, [row('settle', 'Revaluation', 0, -1_000_000, 2)], 'settle', '49500000'],
    ['that came to nothing', 10_000, [], null, '50000000'],
  ])('leaves out what a settlement of the old COGS queue took: %s', (_name, _costAtSale, settle, movementId, sold) => {
    const history = [row('run', 'In', 10_000, 100_000_000, 1), ...settle, row('sell', 'Out', 5_000, -Number(sold), 4)];
    const [step, settlements] = [at('run', 95_000_000), [{ at: new Date(3_000), qty: 1_000, movementId }]];
    expect(settledParts(history, step, settlements).map((p) => p.toFixed(2))).toEqual(['-500000.00']);
    expect([read(history, step, 5_000), read(history, withSettlements(step, settlements), 5_000)]).toEqual([['-2500000.00', true], ['-2250000.00', true]]);
    // Settled before the error arose, it took nothing of it.
    const early = [{ at: new Date(500), qty: 1_000, movementId: null }];
    expect([settledParts(history, step, early).map((p) => p.toFixed(2)), read(history, withSettlements(step, early), 5_000)]).toEqual([['0.00'], ['-2500000.00', true]]);
  });

  it('is worked out on top of the errors before it, so the amounts add up', () => {
    const openings = ['a', 'b', 'c'].map((id, i) => row(id, 'In', 1_000, 10_000_000, i + 1));
    const all = [...openings, row('buy', 'In', 1_000, 20_000_000, 4)];
    expect([read(all, without('b'), 4_000), read(all, without('c'), 4_000, [without('b')])]).toEqual([['3333333.33', true], ['6666666.67', true]]);
  });
});

describe('excess of a run over its output rows', () => {
  const out = (movementId: string, value: number, isByproduct = false) => ({ movementId, itemId: movementId, isByproduct, value });
  const split = (byproductValue: number, rows: ReturnType<typeof out>[]) =>
    splitOutputExcess({ runId: 'r', totalCost: '12000000', byproductValue: String(byproductValue) }, rows).map((o) => [o.movementId, o.excess.toFixed(2)]);

  it('is on the main output while the by-products stay within the cost, shared by value', () => {
    expect(split(2_000_000, [out('a', 9_000_000), out('b', 4_500_000), out('dedak', 2_000_000, true)])).toEqual([['a', '2333333.33'], ['b', '1166666.67']]);
  });

  it('is on by-products above the cost, and then on the whole main output', () => {
    expect(split(13_000_000, [out('a', 500_000), out('dedak', 13_000_000, true)])).toEqual([['dedak', '1000000.00'], ['a', '500000.00']]);
  });
});
