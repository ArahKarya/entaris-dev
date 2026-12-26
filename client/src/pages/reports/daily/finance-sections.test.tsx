import { describe, it, expect, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import { DepositsSection, FinanceSection, ReceivablesSection } from './finance-sections';
import type { DailyData } from './types';

/** The E2-R24 acceptance day (5 March, opened later) as GET /reports/daily sends it. */
const FINANCE: DailyData['finance'] = {
  summary: { totalIn: 7_000_000, totalOut: 5_000_000, netCashFlow: 2_000_000, otherIn: 1_000_000, otherOut: 0, totalCash: 9_000_000 },
  manualJournals: 1,
  cashBankBalances: [{ accountId: 'a1', accountNumber: '1.1.2', accountName: 'Bank BRI', balance: 9_000_000 }],
  paymentsIn: [{ paymentNumber: 'PAY-1', partyName: 'CV Maju', amount: 6_000_000 }],
  paymentsOut: [{ paymentNumber: 'PAY-2', partyName: 'UD Tani', amount: 5_000_000 }],
};

const label = (text: string) => screen.getByText(text).parentElement?.textContent ?? '';

beforeAll(async () => {
  await i18n.changeLanguage('id');
});

describe('daily report finance sections (E2-R24)', () => {
  it('shows the ledger cash movement not on a listed payment and the end-of-day balances', () => {
    render(<FinanceSection data={FINANCE} />);
    expect(label('Penerimaan di luar Pembayaran')).toMatch(/1[.,]000[.,]000/);
    expect(screen.getByText('Saldo Kas & Bank (akhir hari)')).toBeTruthy();
    expect(screen.getByText(/1\.1\.2 · Bank BRI/)).toBeTruthy();
  });

  it('lists the receivable per party with the GL difference, the row without a party named', () => {
    render(<ReceivablesSection data={{
      summary: { totalOutstanding: 7_500_000, totalOverdue: 0, unaged: 400_000, totalCustomers: 2 },
      byCustomer: [
        { partyId: 'c1', customerName: 'CV Maju', current: 7_100_000, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, unaged: 0, total: 7_100_000 },
        { partyId: null, customerName: 'Tanpa pihak', current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, unaged: 400_000, total: 400_000 },
      ],
    }} />);
    expect(screen.getByText('Penyesuaian & Selisih Buku Besar')).toBeTruthy();
    expect(screen.getByText('Tanpa pihak').closest('tr')?.textContent).toMatch(/400[.,]000/);
  });

  it('shows Customer deposits per party', () => {
    render(<DepositsSection side="customer" data={{
      summary: { totalDeposits: 2_000_000, totalApplied: 0, totalRefunded: 0, totalRemaining: 2_000_000 },
      deposits: [{ partyId: 'c1', customerName: 'CV Maju', remaining: 2_000_000 }],
    }} />);
    expect(screen.getByText('Uang Muka Customer')).toBeTruthy();
    expect(screen.getByText('CV Maju').closest('tr')?.textContent).toMatch(/2[.,]000[.,]000/);
  });
});
