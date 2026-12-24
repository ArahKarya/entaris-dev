import { describe, expect, it } from 'vitest';
import { LINE_COLUMNS, exactKey, guaranteeInputOf, lineOf, looseKey, parseGuaranteeLines } from '../guaranteeLines';

const LINE = {
  ref: 'A-1', party: 'PT Uji', guarantee_type: 'Pelaksanaan', project_name: 'Gudang', reference_no: 'SPK/1', deposit_date: '2518-06-15', amount: '200000000',
};
const csv = (...rows: Record<string, string>[]) => [[...LINE_COLUMNS], ...rows.map((r) => LINE_COLUMNS.map((c) => r[c] ?? ''))].map((r) => r.join(';')).join('\r\n');

describe('guarantees file of e11-guarantee-register', () => {
  it('reads a file an Indonesian spreadsheet saved, in the order of ref', () => {
    const lines = parseGuaranteeLines(csv({ ...LINE, ref: 'B-1', amount: '150000000,50' }, LINE));
    expect(lines.map((l) => [l.ref, l.amount])).toEqual([['A-1', '200000000'], ['B-1', '150000000.50']]);
    expect(guaranteeInputOf(lines[1], 'p')).toEqual({
      date: '2518-06-15', partyId: 'p', guaranteeType: 'Pelaksanaan', projectName: 'Gudang', referenceNo: 'SPK/1', amount: 150_000_000.5, expectedReturnDate: null, notes: null,
    });
  });

  it('gives back the line written into a plan row', () => {
    const [line] = parseGuaranteeLines(csv(LINE));
    expect(lineOf({ detail: { ...line, notes: null, document: 'A-1' } })).toEqual(line);
  });

  it.each([
    [{ ref: 'A:1' }, 'line 2: ref takes letters'],
    [{ party: '' }, 'line 2: party is empty'],
    [{ amount: '200.000.000' }, 'line 2: amount "200.000.000"'],
    [{ amount: '0' }, 'line 2: amount: '],
    [{ guarantee_type: 'Tender' }, 'line 2: guaranteeType'],
    [{ project_name: '' }, 'line 2: projectName'],
    [{ deposit_date: '15/06/2518' }, 'line 2: date'],
    [{ not_a_duplicate: 'ya' }, 'line 2: not_a_duplicate'],
  ])('refuses the whole file for %j', (change, problem) => {
    expect(() => parseGuaranteeLines(csv({ ...LINE, ...change }))).toThrow(problem);
  });

  it('refuses a missing column and a ref used twice', () => {
    expect(() => parseGuaranteeLines('ref,party\nA,PT Uji')).toThrow('lacks the columns: guarantee_type');
    expect(() => parseGuaranteeLines(csv(LINE, { ...LINE, project_name: 'Lain' }))).toThrow('line 3: ref A-1 is used twice');
  });

  it('tells the same guarantee from one that only looks like it', () => {
    const g = { partyId: 'p', day: '2518-06-15', amount: '200', type: 'Pelaksanaan', project: 'Gudang  Baru', reference: null };
    expect(exactKey({ ...g, amount: '200.00', project: ' gudang baru', reference: '' })).toBe(exactKey(g));
    expect(exactKey({ ...g, project: 'Gudang Lama' })).not.toBe(exactKey(g));
    expect(looseKey({ ...g, amount: '200.00' })).toBe(looseKey(g));
    expect(looseKey({ ...g, day: '2518-06-16' })).not.toBe(looseKey(g));
  });
});
