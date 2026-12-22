import { describe, it, expect } from 'vitest';
import { notesDatedAfter } from './invoice-delivery-billing';

describe('notesDatedAfter', () => {
  const notes = [
    { doNumber: 'DO-1', date: '2026-12-01T00:00:00.000Z' },
    { doNumber: 'DO-2', date: '2026-12-10T00:00:00.000Z' },
    { doNumber: 'DO-3', date: '2026-12-11' },
  ];

  it('lists only notes dated after the invoice day; the same day is allowed', () => {
    expect(notesDatedAfter(notes, '2026-12-10')).toEqual(['DO-3']);
  });

  it('is empty when every note is on or before the invoice day, or without an invoice day', () => {
    expect(notesDatedAfter(notes, '2026-12-31')).toEqual([]);
    expect(notesDatedAfter(notes, '')).toEqual([]);
  });
});
