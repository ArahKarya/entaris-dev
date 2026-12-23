import { describe, expect, it } from 'vitest';
import { splitOutputExcess } from '../../production/productionAudit';
import type { ValueReplayRow } from '../../../utils/weightedAverageReplay';
import { parseValueCorrections } from '../inventoryValueCorrection';
import { auditKeys, correctionInStock } from '../inventoryValueFindings';

const HEADER = 'script,key,document,amount,accounts,origin_fy,decision';

describe('plan file of the inventory value corrections', () => {
  it('reads the decided lines only, as a spreadsheet saves them', () => {
    const lines = parseValueCorrections([
      HEADER, "s,OUT-1-a,BRS,'-5000000.00,5.12,2027,apply", 's,b,BRS,"2500,50",3.2,2026, Counter: 6.38 ', 's,c,BRS,,,,', 's,d,BRS,-1,5.12,2027,SKIP',
    ].join('\n'));
    expect(lines.map((l) => [l.key, l.amount.toFixed(2), l.accountNumber, l.counterChosen, l.originFiscalYear])).toEqual([
      ['OUT-1-a', '-5000000.00', '5.12', false, '2027'], ['b', '2500.50', '6.38', true, '2026'],
    ]);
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
  const row = (id: string, movementType: ValueReplayRow['movementType'], quantity: number, valueDelta: number, s: number): ValueReplayRow =>
    ({ id, movementNumber: `SM-${s}`, movementType, quantity, valueDelta, createdAt: new Date(1_000 * s) });
  const rows = [row('in', 'In', 1_000, 12_000_000, 1), row('out', 'Out', 400, -4_800_000, 2)];
  const corrected = rows.map((r) => (r.id === 'in' ? { ...r, valueDelta: 10_000_000 } : r));

  it('is the stock on hand times the difference per unit, and says when the history does not explain the stock', () => {
    const read = (stock: number) => { const p = correctionInStock(rows, corrected, stock); return p && [p.amount.toFixed(2), p.explained]; };
    expect([read(600), read(900), read(0)]).toEqual([['-1200000.00', true], ['-1800000.00', false], ['0.00', true]]);
  });

  it('is unknown when the replay ends without stock', () => {
    expect(correctionInStock([rows[1]], [rows[1]], 600)).toBeNull();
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
