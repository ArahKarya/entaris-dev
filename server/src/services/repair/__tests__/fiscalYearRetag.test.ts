// The pure rules of e11-fiscal-year-retag (plan step 11, PR-11.L3): the class of a journal whose years are all open.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { classifyRetag, type RetagFacts } from '../fiscalYearRetag';

const facts: RetagFacts = { strayRows: false, otherDates: false, balanced: true, documentTyped: false, sttPair: false };

describe('classifyRetag', () => {
  const cases: [string, Partial<RetagFacts>, string, string[]?][] = [
    ['nothing against the move', {}, 'repair journal-year-differs'],
    ['half of an old goods receipt cancel', { sttPair: true }, 'repair legacy-stt-pair', ['skip', 'apply']],
    ['a ledger row in a third year', { strayRows: true, sttPair: true }, 'review ledger-year-differs'],
    ['a ledger row dated in another year', { otherDates: true, sttPair: true }, 'review ledger-date-differs'],
    ['rows that do not balance', { balanced: false, sttPair: true }, 'review ledger-unbalanced'],
    ['a document with ledger rows of its own', { documentTyped: true, sttPair: true }, 'review doc-typed-ale'],
    ['a stray row counts before its date', { strayRows: true, otherDates: true, balanced: false }, 'review ledger-year-differs'],
  ];
  it.each(cases)('%s', (_name, over, expected, choices) => {
    const verdict = classifyRetag({ ...facts, ...over });
    expect(`${verdict.cls} ${verdict.cause}`).toBe(expected);
    expect(verdict.choices).toEqual(choices);
  });
});
