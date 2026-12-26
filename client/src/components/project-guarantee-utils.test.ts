import { describe, expect, it } from 'vitest';
import type { ProjectGuaranteeRow } from './ProjectGuaranteeDetailSheet';
import { exactRupiah } from '@/lib/format';
import { documentDay, earliestSettlementDay, settlementFigures, toGuaranteeExportRows } from './project-guarantee-utils';

const settlement = (day: string, isCancelled = false) => ({ id: day, date: `${day}T00:00:00.000Z`, returnAmount: '1', forfeitAmount: '0', isCancelled });
const row: ProjectGuaranteeRow = {
  id: 'g1', guaranteeNumber: 'UJ-202602-0001', date: '2026-02-20T00:00:00.000Z', guaranteeType: 'Pelaksanaan', projectName: 'Proyek Uji',
  amount: '50000000', status: 'Selesai', party: { id: 'p1', name: 'PT Pemberi' }, totalReturned: 0, totalForfeited: 0, outstanding: 50_000_000,
};
const figures = (over: Partial<Parameters<typeof settlementFigures>[0]>) =>
  settlementFigures({ outstanding: 100_000_000, returned: 0, forfeited: 0, roundRequested: false, ...over });

describe('settlementFigures', () => {
  it('E8-R7: allows no tolerance above the remainder', () => {
    expect(figures({ returned: 100_000_000 })).toMatchObject({ valid: true, after: 0, problem: null });
    expect(figures({ returned: 100_000_000.01 })).toMatchObject({ valid: false, problem: 'total' });
  });

  it('E8-R7: 99.999.999,99 leaves 0,01 unless the remainder is rounded off', () => {
    expect(figures({ returned: 99_999_999.99 })).toMatchObject({ valid: true, roundable: 0.01, rounded: false, after: 0.01 });
    expect(figures({ returned: 99_999_999.99, roundRequested: true })).toMatchObject({ valid: true, rounded: true, after: 0 });
  });

  it('rounds at most Rp 1, also when nothing is returned or forfeited', () => {
    expect(figures({ returned: 99_999_999, roundRequested: true })).toMatchObject({ roundable: 1, rounded: true });
    expect(figures({ returned: 99_999_998.99, roundRequested: true })).toMatchObject({ roundable: 0, rounded: false, after: 1.01 });
    expect(figures({ outstanding: 0.01 })).toMatchObject({ valid: false, roundable: 0.01 });
    expect(figures({ outstanding: 0.01, roundRequested: true })).toMatchObject({ valid: true, rounded: true });
  });

  it('adds cents without float noise and refuses a third decimal', () => {
    expect(figures({ outstanding: 0.3, returned: 0.1, forfeited: 0.2 })).toMatchObject({ valid: true, total: 0.3, after: 0 });
    expect(figures({ returned: 10.005 })).toMatchObject({ valid: false, problem: 'decimals' });
  });
});

describe('earliestSettlementDay', () => {
  it('takes the latest of the deposit, the active settlements and the opening day', () => {
    expect(earliestSettlementDay(row)).toBe('2026-02-20');
    expect(earliestSettlementDay({ ...row, settlements: [settlement('2026-03-05'), settlement('2026-04-01', true)] })).toBe('2026-03-05');
    expect(earliestSettlementDay({ ...row, date: '2025-06-01T00:00:00.000Z', openingAsOf: '2026-01-01T00:00:00.000Z' })).toBe('2026-01-01');
  });

  it('reads a row stored at local midnight as its local day', () => {
    expect(documentDay(new Date(2026, 1, 20).toISOString())).toBe('2026-02-20');
  });
});

describe('figures on screen and in Excel', () => {
  it('shows cents only when there are any', () => {
    expect(exactRupiah('50000000.00')).toMatch(/Rp\s50\.000\.000$/);
    expect(exactRupiah(0.01)).toMatch(/Rp\s0,01$/);
  });

  it('adds the holding account and the status of the day only for an as-of export', () => {
    const [today] = toGuaranteeExportRows([row], '');
    expect(today).toMatchObject({ Nomor: 'UJ-202602-0001', Sisa: 50_000_000, Status: 'Selesai' });
    expect(today).not.toHaveProperty('Akun pemegang saldo');

    const [then] = toGuaranteeExportRows([{
      ...row, statusAsOf: 'Disetor', comparedToGl: false, guaranteeAccount: { id: 'a', accountNumber: '1.8', name: 'Uang Jaminan' },
    }], '2026-03-31');
    expect(then).toMatchObject({ Status: 'Disetor', 'Akun pemegang saldo': '1.8 · Uang Jaminan', 'Dihitung di buku besar': 'Belum' });
  });
});
