import { describe, expect, it } from 'vitest';
import { poolByAmount, suggestLine, type OpenEntry, type OpenLine } from '../reconciliationSuggest';

const line = (over: Partial<OpenLine> = {}): OpenLine => ({ id: 'l1', amount: '1000.00', description: 'TRSF PT Maju Jaya', day: '2629-01-10', sameAmount: 1, matchVoided: false, ...over });
const entry = (id: string, day: string, description: string | null = null): OpenEntry => ({ id, amount: '1000.00', description, referenceNumber: null, day });
const suggest = (l: OpenLine, entries: OpenEntry[]) => suggestLine(l, poolByAmount(entries).get(l.amount ?? '') ?? []);
const ids = (l: OpenLine, entries: OpenEntry[]) => suggest(l, entries).candidates.map((c) => c.ledgerEntryId);

describe('suggestLine', () => {
  it('orders by days apart, then by how much the descriptions agree, and keeps three', () => {
    const entries = [
      entry('far', '2629-01-01', 'TRSF PT Maju Jaya'), entry('other', '2629-01-12', 'Bunga bank'),
      entry('alike', '2629-01-08', 'Terima dari PT Maju Jaya'), entry('near', '2629-01-11'),
    ];
    const got = suggest(line(), entries);
    expect(got.candidates.map((c) => [c.ledgerEntryId, c.daysApart])).toEqual([['near', 1], ['alike', 2], ['other', 2]]);
    expect(got.candidates[1].similarity).toBeGreaterThan(got.candidates[2].similarity);
    expect([got.hasil, got.candidateCount]).toEqual(['ada_calon', 4]);
  });

  it('compares descriptions only when the line has no date', () => {
    const got = suggest(line({ day: null }), [entry('a', '2629-01-10', 'Bunga'), entry('b', '2629-01-31', 'PT Maju Jaya')]);
    expect(got.candidates.map((c) => [c.ledgerEntryId, c.daysApart])).toEqual([['b', null], ['a', null]]);
  });

  it('compares only the start of a description of several megabytes', () => {
    const words = Array.from({ length: 900_000 }, (_, i) => i.toString(36).padStart(4, '0')).join(' ');
    const description = `TRSF PT Maju Jaya ${words}`;
    const entries = Array.from({ length: 999 }, (_, i) => entry(`e${i}`, '2629-01-10', 'Biaya transfer'));
    const got = suggest(line({ day: null, description }), [...entries, entry('alike', '2629-01-10', 'TRSF PT Maju Jaya')]);
    expect([got.candidates[0].ledgerEntryId, got.candidateCount, got.statementDesc?.length]).toEqual(['alike', 1000, 201]);
    // Over all 900,000 words it would round to 0.
    expect(got.candidates[0].similarity).toBeGreaterThan(0.1);
    expect(suggest(line(), [entry('long', '2629-01-10', description)]).candidates[0].similarity).toBeGreaterThan(0.1);
  });

  it('keeps ledger order for entries that are equally good', () => {
    expect(ids(line(), ['a', 'b', 'c', 'd'].map((id) => entry(id, '2629-01-10')))).toEqual(['a', 'b', 'c']);
  });

  it('is certain only for a single candidate in both directions', () => {
    const certainty = (l: OpenLine, entries: OpenEntry[]) => suggest(l, entries).candidates.map((c) => c.keyakinan);
    expect(certainty(line(), [entry('a', '2629-01-10')])).toEqual(['tinggi']);
    expect(certainty(line({ sameAmount: 2 }), [entry('a', '2629-01-10')])).toEqual(['rendah']);
    expect(certainty(line(), [entry('a', '2629-01-10'), entry('b', '2629-06-10')])).toEqual(['rendah', 'rendah']);
  });

  it('says so when no entry has the amount, or the line has none', () => {
    for (const l of [line({ amount: '999.99' }), line({ amount: null })]) {
      expect(suggest(l, [entry('a', '2629-01-10')])).toMatchObject({ hasil: 'tidak_ada_pasangan', candidateCount: 0, candidates: [] });
    }
  });
});
