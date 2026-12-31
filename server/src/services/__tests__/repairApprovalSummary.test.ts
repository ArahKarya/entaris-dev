import { describe, expect, it } from 'vitest';
import { repairSummaryText, withReadableSummary } from '../repairApprovalSummary';

describe('repairSummaryText (screen check M3)', () => {
  it('a waiting request will write, a used one wrote, a refused one never will', () => {
    expect(repairSummaryText('2 baris akan ditulis', 'Pending', 'id')).toBe('2 baris akan ditulis');
    expect(repairSummaryText('2 baris akan ditulis', 'Approved', 'en')).toBe('2 rows will be written');
    expect(repairSummaryText('2 baris akan ditulis, 1 dilewati', 'Used', 'id')).toBe('2 baris ditulis, 1 dilewati');
    expect(repairSummaryText('1 baris akan ditulis, 3 dilewati', 'Used', 'en')).toBe('1 row written, 3 skipped');
    expect(repairSummaryText('2 baris akan ditulis', 'Rejected', 'en')).toBe('2 rows not written');
    expect(repairSummaryText('2 baris akan ditulis', 'Expired', 'id')).toBe('2 baris tidak ditulis');
  });

  it('reads the past-tense text stored before 5.0.0 by the status', () => {
    expect(repairSummaryText('2 baris ditulis', 'Pending', 'id')).toBe('2 baris akan ditulis');
    expect(repairSummaryText('2 baris ditulis', 'Pending', 'en')).toBe('2 rows will be written');
  });

  it('translates the other summaries for an English reader and keeps them in Indonesian', () => {
    expect(repairSummaryText('Batalkan run r-1 (memo M/1)', 'Pending', 'en')).toBe('Undo run r-1 (memo M/1)');
    expect(repairSummaryText('Tutup run r-1 apa adanya (memo M/1)', 'Pending', 'en')).toBe('Close run r-1 as it is (memo M/1)');
    expect(repairSummaryText('1 selisih diterima', 'Used', 'en')).toBe('1 difference accepted');
    expect(repairSummaryText('3 barang dicatat di Gudang Selisih sebelum upgrade, tanpa jurnal. Memo disetujui Bu Ani.', 'Pending', 'en'))
      .toBe('3 items recorded in the warehouse Gudang Selisih before the upgrade, without a journal. Memo approved by Bu Ani.');
    expect(repairSummaryText('Batalkan run r-1 (memo M/1)', 'Pending', 'id')).toBe('Batalkan run r-1 (memo M/1)');
    expect(repairSummaryText('Sesuatu yang lain', 'Pending', null)).toBe('Sesuatu yang lain');
  });

  it('returns a copy with only the summary changed', () => {
    const row = { id: 'a', summary: '2 baris akan ditulis', status: 'Used' };
    expect(withReadableSummary(row, 'en')).toEqual({ id: 'a', summary: '2 rows written', status: 'Used' });
    expect(row.summary).toBe('2 baris akan ditulis');
  });
});
