import { describe, expect, it, vi } from 'vitest';
import { freeNoteTypeOf, withNoteCost } from '../approvalNoteCost';

const mappings = [
  { role: 'SAMPLE_EXPENSE', account: { accountNumber: '6.42', name: 'Sampel dan Promosi' } },
  { role: 'DONATION_EXPENSE', account: { accountNumber: '6.18', name: 'Sumbangan' } },
];
const db = () => ({ systemAccountMapping: { findMany: vi.fn(async () => mappings) } });
const note = (noteType?: string) => ({ id: noteType ?? 'none', documentType: 'DeliveryOrder', payload: noteType ? { noteType } : {} });

describe('noteCost of a waiting Surat Jalan (screen check M4)', () => {
  it('only goods given away have it', () => {
    expect(['SAMPLE', 'DONATION', 'REPLACEMENT'].map((t) => freeNoteTypeOf(note(t)))).toEqual(['SAMPLE', 'DONATION', 'REPLACEMENT']);
    expect([freeNoteTypeOf(note('SALES')), freeNoteTypeOf(note()), freeNoteTypeOf({ documentType: 'PurchaseInvoice', payload: { noteType: 'SAMPLE' } })]).toEqual([null, null, null]);
  });

  it('names the account of each type with one read, and null for a role without one', async () => {
    const reader = db();
    const rows = await withNoteCost(reader as never, [note('SAMPLE'), note('SALES'), note('REPLACEMENT'), note('DONATION')]);
    expect(rows.map((r) => r.noteCost ?? null)).toEqual([
      { noteType: 'SAMPLE', account: { accountNumber: '6.42', name: 'Sampel dan Promosi' } },
      null,
      { noteType: 'REPLACEMENT', account: null },
      { noteType: 'DONATION', account: { accountNumber: '6.18', name: 'Sumbangan' } },
    ]);
    expect(reader.systemAccountMapping.findMany).toHaveBeenCalledTimes(1);
  });

  it('reads nothing without such a note', async () => {
    const reader = db();
    expect(await withNoteCost(reader as never, [note('SALES')])).toEqual([note('SALES')]);
    expect(reader.systemAccountMapping.findMany).not.toHaveBeenCalled();
  });
});
