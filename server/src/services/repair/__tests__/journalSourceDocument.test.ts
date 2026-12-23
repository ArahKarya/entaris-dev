import { describe, it, expect } from 'vitest';
import { documentNumberCandidates } from '../journalSourceDocument';

describe('documentNumberCandidates', () => {
  it('lists the numbers a document journal may be named after, longest first', () => {
    expect(documentNumberCandidates('JV-PI-252303-0001-REV-2')).toEqual([
      'PI-252303-0001-REV-2', 'PI-252303-0001-REV', 'PI-252303-0001', 'PI-252303', 'PI',
    ]);
    expect(documentNumberCandidates('JV-COGS-SI-252303-0001')[0]).toBe('SI-252303-0001');
  });

  it('finds none in a plain journal number or in another series', () => {
    for (const number of ['JV-252303-0001', 'JV-252303-12345', 'CLOSE-2523', 'DEP-252303-0001', 'OB-1', 'JV-']) {
      expect(documentNumberCandidates(number), number).toEqual([]);
    }
  });
});
