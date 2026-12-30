import { describe, it, expect } from 'vitest';
import { documentJournalNumber } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import { NOTE_TYPES, NOTE_COST_ROLE, isBillableNote, isFreeGoodsNote, noteCostJournalBase } from '../deliveryCost';
import { assertNotConsigned } from '../inventory/consignmentGuard';
import { reopenDeadline } from '../reopenDeadline';
import { accrualJournalNumbers } from '../revenueAccrual';

describe('reopenDeadline', () => {
  it('is the last day of the fourth month after the year end, by the WIB day', () => {
    expect(reopenDeadline('2026-12-31')).toBe('2027-04-30');
    // 31 Dec stored at local midnight and at the end of the local day.
    expect(reopenDeadline(new Date('2026-12-30T17:00:00Z'))).toBe('2027-04-30');
    expect(reopenDeadline(new Date('2026-12-31T16:59:59Z'))).toBe('2027-04-30');
  });

  it('follows a broken fiscal year, February included', () => {
    expect(reopenDeadline('2026-06-30')).toBe('2026-10-31');
    expect(reopenDeadline('2027-10-31')).toBe('2028-02-29');
    expect(reopenDeadline('2026-10-31')).toBe('2027-02-28');
    expect(reopenDeadline('2026-08-31')).toBe('2026-12-31');
  });
});

describe('note types', () => {
  it('have a cost account role, a number family and a billing rule each', () => {
    expect(NOTE_TYPES.map((t) => [t, NOTE_COST_ROLE[t], noteCostJournalBase(t, 'DO-1'), isBillableNote(t), isFreeGoodsNote(t)])).toEqual([
      ['SALES', 'COGS', 'JV-COGS-DO-1', true, false],
      ['SAMPLE', 'SAMPLE_EXPENSE', 'JV-DO-1', false, true],
      ['DONATION', 'DONATION_EXPENSE', 'JV-DO-1', false, true],
      ['REPLACEMENT', 'REPLACEMENT_EXPENSE', 'JV-DO-1', false, true],
      ['CONSIGNMENT_RETURN', 'COGS', 'JV-COGS-DO-1', false, false],
    ]);
  });

  it('accrual numbers stay outside the families of the note', () => {
    const { accrual, reversal } = accrualJournalNumbers('DO-202611-0001', '2026-11', 2);
    expect([accrual, reversal]).toEqual(['JV-AKR-DO-202611-0001-202611-2', 'JV-AKR-DO-202611-0001-202611-2-B']);
  });
});

describe('documentJournalNumber', () => {
  const tx = (used: string[]) => ({ journalEntry: { findMany: async () => used.map((entryNumber) => ({ entryNumber })) } }) as never;

  it('is the base, then -R2, -R3 once voided journals hold the numbers', async () => {
    expect(await documentJournalNumber(tx([]), 'JV-COGS-DO-1')).toBe('JV-COGS-DO-1');
    expect(await documentJournalNumber(tx(['JV-COGS-DO-1']), 'JV-COGS-DO-1')).toBe('JV-COGS-DO-1-R2');
    expect(await documentJournalNumber(tx(['JV-COGS-DO-1', 'JV-COGS-DO-1-R2', 'JV-COGS-DO-1-REV']), 'JV-COGS-DO-1')).toBe('JV-COGS-DO-1-R3');
  });
});

describe('assertNotConsigned', () => {
  const tx = (names: string[]) => ({ inventoryItem: { findMany: async () => names.map((name) => ({ name })) } }) as never;

  it('passes own goods and lines without an item', async () => {
    await expect(assertNotConsigned(tx([]), ['a', null, undefined], 'Invoice')).resolves.toBeUndefined();
    await expect(assertNotConsigned(tx(['never read']), [null], 'Invoice')).resolves.toBeUndefined();
  });

  it('names the consigned goods it refuses', async () => {
    const err = await assertNotConsigned(tx(['Beras, Titipan: A']), ['x'], 'Surat Jalan penjualan').catch((e) => e);
    expect(err).toBeInstanceOf(BusinessError);
    expect(err).toMatchObject({ code: 'ITEM_CONSIGNED', message: expect.stringContaining('Beras, Titipan: A') });
  });
});
