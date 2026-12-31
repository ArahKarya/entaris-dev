import { describe, it, expect, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import { ProductionSection, SalesSection } from './trade-sections';
import type { DailyData } from './types';

/** The E6-R13 acceptance day as GET /reports/daily sends it: 60% on 10.000 kg, 40% on 100 kg, a pcs run. */
const PRODUCTION: DailyData['production'] = {
  summary: { totalRuns: 3, totalInputKg: 10_100, totalOutputKg: 6_040, totalByProductKg: 3_000, avgYield: 59.8, runsWithYield: 2 },
  runs: [
    {
      runNumber: 'PR-1', yieldPct: 60, inputKg: 10_000, outputKg: 6_000, byProductKg: 3_000,
      inputs: [{ itemName: 'Gabah', quantity: 10_000, unit: 'Kg' }],
      outputs: [
        { itemName: 'Beras', quantity: 6_000, unit: 'Kg', isByProduct: false },
        { itemName: 'Bekatul', quantity: 1_000, unit: 'Kg', isByProduct: true },
        { itemName: 'Sekam', quantity: 2_000, unit: 'Kg', isByProduct: true },
      ],
    },
    { runNumber: 'PR-2', yieldPct: 40, inputKg: 100, outputKg: 40, byProductKg: 0, inputs: [{ itemName: 'Gabah', quantity: 100, unit: 'Kg' }], outputs: [{ itemName: 'Beras', quantity: 40, unit: 'Kg', isByProduct: false }] },
    { runNumber: 'PR-3', yieldPct: null, inputKg: 0, outputKg: 0, byProductKg: 0, inputs: [{ itemName: 'Karung', quantity: 10, unit: 'Pcs' }], outputs: [{ itemName: 'Pack', quantity: 10, unit: 'Pcs', isByProduct: false }] },
  ],
};

beforeAll(async () => {
  await i18n.changeLanguage('id');
});

describe('daily report ProductionSection (E6-R13)', () => {
  it('shows the weighted yield, the by-product kg and the by-products of a run', () => {
    render(<ProductionSection data={PRODUCTION} />);
    expect(screen.getByText('59,8%')).toBeTruthy();
    expect(screen.getByText('Produk Samping')).toBeTruthy();
    expect(screen.getByText(/Bekatul \(1[.,]000 Kg\) \*/)).toBeTruthy();
    expect(screen.getByText(/Sekam \(2[.,]000 Kg\) \*/)).toBeTruthy();
    expect(screen.getByText(/dari 2 produksi berbasis kg/)).toBeTruthy();
  });

  it('shows a dash, not 0%, without a kg-based run', () => {
    render(<ProductionSection data={{ ...PRODUCTION, summary: { ...PRODUCTION.summary, avgYield: null, runsWithYield: 0 }, runs: [PRODUCTION.runs[2]] }} />);
    const avg = screen.getByText('Yield Rata-rata');
    expect(avg.parentElement?.textContent).toContain('—');
    expect(screen.queryByText('0%')).toBeNull();
  });
});

describe('daily report SalesSection (E2-R24, owner default #6)', () => {
  it('shows the returns of the day and each invoice DPP next to its grand total, revenue with its sign', () => {
    const sales: DailyData['sales'] = {
      summary: { count: 1, totalQty: 1, totalRevenue: -2_000_000, returnRevenue: 12_000_000, totalNewReceivables: 11_100_000 },
      invoices: [{ invoiceNumber: 'SI-1', customerName: 'CV Maju', items: [{ itemName: 'Beras' }], totalQty: 1, dpp: 10_000_000, grandTotal: 11_100_000, outstanding: 11_100_000 }],
    };
    render(<SalesSection data={sales} />);
    expect(screen.getByText('Retur (DPP)').parentElement?.textContent).toMatch(/12[.,]000[.,]000/);
    expect(screen.getByText('Pendapatan (DPP)').parentElement?.textContent).toMatch(/-\s?Rp\s?2[.,]000[.,]000|Rp\s?-2[.,]000[.,]000|\(Rp\s?2[.,]000[.,]000\)/);
    expect(screen.getByRole('columnheader', { name: 'DPP' })).toBeTruthy();
    expect(screen.getByText(/Rp\s?10[.,]000[.,]000/)).toBeTruthy();
  });

  it('shows the accrual beside the revenue only on a day that has one, with its sign', () => {
    const summary = { count: 0, totalQty: 0, totalRevenue: 0, returnRevenue: 0, totalNewReceivables: 0 };
    const { rerender } = render(<SalesSection data={{ summary: { ...summary, accruedRevenue: 0 }, invoices: [] }} />);
    expect(screen.queryByText('Pendapatan belum ditagih')).toBeNull();
    rerender(<SalesSection data={{ summary: { ...summary, accruedRevenue: -3_600_000 }, invoices: [] }} />);
    expect(screen.getByText('Pendapatan belum ditagih').parentElement?.textContent).toMatch(/-\s?Rp\s?3[.,]600[.,]000|Rp\s?-3[.,]600[.,]000|\(Rp\s?3[.,]600[.,]000\)/);
  });
});
