import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { LedgerAccountCard, type AccountLedger } from './LedgerAccountCard';
import LedgerDetailDrawer from './LedgerDetailDrawer';
import { ScheduleReport } from './ScheduleReport';

// Findings 36 and 37 in the due-date schedules and the ledger: hidden columns are marked, and on a
// phone the outstanding amount of an invoice stays in view.

const account: AccountLedger = {
  accountId: 'kas', accountNumber: '1.1.1', accountName: 'Kas Kecil', rootType: 'ASSET',
  openingBalance: 0, totalDebit: 1000, totalCredit: 0, closingBalance: 1000,
  entries: [{ id: 'e1', date: '2026-12-01', debit: 1000, credit: 0, description: 'Setoran', referenceType: 'JournalEntry', runningBalance: 1000 }],
};

const wrap = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );

const schedule = async () => {
  get.mockResolvedValue({ data: {
    invoices: [{ id: 'i1', invoiceNumber: 'INV-1', customerName: 'Toko Budi', date: '2026-12-01', dueDate: '2026-12-15', outstanding: 2500000, daysUntilDue: -12, status: 'overdue' }],
    summary: { totalOutstanding: 2500000, overdueAmount: 2500000, dueSoonAmount: 0, totalInvoices: 1 }, total: 1,
  } });
  wrap(
    <ScheduleReport
      endpoint="/reports/receivable-schedule" title="Jadwal Piutang" description="" partyHeader="Customer"
      caption="Jadwal piutang per invoice" emptyText="" fileName="jadwal" summary={() => []}
    />,
  );
  await screen.findByRole('row', { name: /INV-1/ });
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(700);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(358);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('wide report tables with their own layout', () => {
  it('the due-date schedule marks the side that hides columns', async () => {
    await schedule();
    expect(screen.getByRole('region', { name: 'Jadwal piutang per invoice' })).toHaveAttribute('data-more', 'end');
  });

  it('an opened ledger account marks it, and stays the panel its button controls', () => {
    wrap(<LedgerAccountCard account={account} expanded onToggle={() => {}} onOpenJournal={() => {}} startDate="" endDate="" snapshot={0} />);
    const table = screen.getByRole('table');
    const region = table.closest('[role=region]')!;
    expect(region).toHaveAttribute('data-more', 'end');
    expect(region).toHaveAttribute('id', screen.getByRole('button', { name: /Kas Kecil/ }).getAttribute('aria-controls'));
  });

  it('the account drawer marks it too', async () => {
    get.mockResolvedValue({ data: { ...account, truncated: false, nextCursor: null } });
    wrap(<LedgerDetailDrawer isOpen onClose={() => {}} accountId="kas" accountName="Kas Kecil" startDate="2026-12-01" endDate="2026-12-31" />);
    const table = await screen.findByRole('table');
    expect(table.closest('[role=region]')).toHaveAttribute('data-more', 'end');
  });
});

describe('due-date schedule on a phone', () => {
  it('stacks partner, due date, days and status under the invoice number and keeps only the amount beside it', async () => {
    await schedule();
    const row = screen.getByRole('row', { name: /INV-1/ });
    const [invoice, ...others] = [...row.querySelectorAll<HTMLElement>('th, td')];
    const stacked = within(invoice).getByTestId('phone-line-i1');
    expect(stacked).toHaveClass('sm:hidden');
    for (const text of ['Toko Budi', /15 Des 2026/, /12 hari lewat/, 'Jatuh Tempo']) expect(within(stacked).getByText(text)).toBeInTheDocument();
    const onPhone = others.filter((cell) => !cell.classList.contains('hidden'));
    expect(onPhone.map((cell) => cell.textContent)).toEqual(['2.500.000']);
    const headers = screen.getAllByRole('columnheader').filter((h) => !h.classList.contains('hidden'));
    expect(headers.map((h) => h.textContent)).toEqual(['No. Invoice', 'Sisa Tagihan (Rp)']);
  });
});
