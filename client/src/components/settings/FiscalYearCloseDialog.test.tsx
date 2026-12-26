import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';

const { get, post, toastError, toastSuccess } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }));

import { FiscalYearCloseDialog, type CloseChecklist } from './FiscalYearCloseDialog';
import type { CloseCheckResult } from './CloseCheckRow';
import { closeCheckLink } from './closeCheckLink';

const YEAR = { id: 'fy-1', name: '2096' };

const ok = (id: string, severity: 'block' | 'warn' = 'block', baselinedCount = 0): CloseCheckResult => ({
  id, severity, status: 'ok', count: 0, baselinedCount, items: [],
});

function list(overrides: Partial<CloseChecklist> & { checks: CloseCheckResult[] }): CloseChecklist {
  return {
    fiscalYear: { id: YEAR.id, name: YEAR.name, startDay: '2096-01-01', endDay: '2096-12-31', isClosed: false },
    canClose: true,
    blocking: 0,
    warnings: 0,
    ...overrides,
  };
}

const blocked = list({
  canClose: false,
  blocking: 1,
  warnings: 1,
  checks: [
    ok('prev-year-open'),
    {
      id: 'depreciation-unposted', severity: 'block', status: 'fail', count: 1, baselinedCount: 0,
      items: [{ key: 'd1', kind: 'DepreciationEntry', label: 'FA-0001 Mesin giling', date: '2096-12-01', amount: '10000000.00' }],
    },
    ok('ale-vs-journal', 'block', 2),
    {
      id: 'do-uninvoiced', severity: 'warn', status: 'fail', count: 7, baselinedCount: 0,
      items: Array.from({ length: 7 }, (_, n) => ({ key: `do${n}`, kind: 'DeliveryOrder', label: `DO-2096-${n}` })),
    },
  ],
});

function renderDialog(onOpenChange = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter><FiscalYearCloseDialog year={YEAR} onOpenChange={onOpenChange} /></MemoryRouter>
    </QueryClientProvider>,
  );
  return { onOpenChange };
}

const closeButton = () => screen.getByRole('button', { name: /tutup buku|close year/i });

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  toastError.mockReset();
  toastSuccess.mockReset();
});

describe('closeCheckLink', () => {
  const link = (kind: string, key: string, label: string) => closeCheckLink({ kind, key, label });
  it('opens the document, or its list searched on the number', () => {
    expect(link('DeliveryOrder', 'do1', 'DO-202612-0015')).toBe('/delivery-orders?q=DO-202612-0015');
    expect(link('DepreciationEntry', 'd1', 'FA-0001 Mesin giling')).toBe('/fixed-assets?q=FA-0001');
    expect(link('PaymentRequest', 'PaymentRequest:pr-1', 'PP-1 Budi')).toBe('/payment-requests/pr-1');
    expect(link('ProductionRunDraft', 'ProductionRunDraft:x', 'DPR-1')).toBe('/inventory?tab=production&view=draft');
    expect(link('StockOpnameDraft', 'StockOpnameDraft:so-1', 'SO-1')).toBe('/stock-opname?tab=drafts&draft=so-1');
    expect(link('SystemAccountRole', 'AR', 'Piutang')).toBeNull();
  });
});

describe('FiscalYearCloseDialog', () => {
  it('links the items and says the year still runs (finding 97)', async () => {
    get.mockResolvedValue({ data: blocked });
    const { onOpenChange } = renderDialog();
    const warn = await screen.findByTestId('close-check-do-uninvoiced');
    expect(screen.getByTestId('year-still-running')).toHaveTextContent('2096');
    const item = within(warn).getByRole('link', { name: 'DO-2096-0' });
    expect(item).toHaveAttribute('href', '/delivery-orders?q=DO-2096-0');
    fireEvent.click(item);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('lists blocking checks and warnings and keeps the close disabled', async () => {
    get.mockResolvedValue({ data: blocked });
    renderDialog();

    const block = await screen.findByTestId('close-check-depreciation-unposted');
    expect(get).toHaveBeenCalledWith('/fiscal-years/fy-1/close-checklist');
    expect(within(block).getByText('FA-0001 Mesin giling')).toBeInTheDocument();
    expect(block.className).toMatch(/danger/);

    const warn = screen.getByTestId('close-check-do-uninvoiced');
    expect(warn.className).toMatch(/warning/);
    // Five delivery notes are listed, the other two are summed up.
    expect(within(warn).getAllByText(/^DO-2096-/)).toHaveLength(5);
    expect(within(warn).getByText(/\+2/)).toBeInTheDocument();

    // A passed check with baselined items says so.
    expect(screen.getByText(/2 (selisih lama|old differences)/)).toBeInTheDocument();
    expect(closeButton()).toBeDisabled();
  });

  it('closes when nothing blocks, even with warnings', async () => {
    get.mockResolvedValue({
      data: list({ warnings: 1, checks: [ok('prev-year-open'), { ...blocked.checks[3]! }] }),
    });
    post.mockResolvedValue({ data: { id: YEAR.id, isClosed: true } });
    const { onOpenChange } = renderDialog();

    await screen.findByTestId('close-check-do-uninvoiced');
    await waitFor(() => expect(closeButton()).toBeEnabled());
    fireEvent.click(closeButton());
    await waitFor(() => expect(post).toHaveBeenCalledWith('/fiscal-years/fy-1/close'));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toastSuccess).toHaveBeenCalled();
  });

  it('a refusal from the server replaces the checklist with the one it returns', async () => {
    get.mockResolvedValue({ data: list({ checks: [ok('prev-year-open'), ok('depreciation-unposted')] }) });
    post.mockRejectedValue({
      response: { data: { error: 'Tahun buku 2096 belum bisa ditutup', code: 'CLOSE_CHECKLIST_FAILED', checklist: blocked } },
    });
    renderDialog();

    await waitFor(() => expect(closeButton()).toBeEnabled());
    fireEvent.click(closeButton());
    expect(await screen.findByTestId('close-check-depreciation-unposted')).toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith('Tahun buku 2096 belum bisa ditutup');
    expect(closeButton()).toBeDisabled();
  });

  it('labels the register checks and the year-end warnings in the user language', async () => {
    const ids = ['fixed-asset-register', 'guarantee-register', 'employee-advance-register', 'reimbursement-payable-register', 'recurring-backlog', 'expense-cutoff'] as const;
    get.mockResolvedValue({
      data: list({
        canClose: false,
        blocking: 4,
        warnings: 2,
        checks: ids.map((id) => ({
          id, severity: id.endsWith('-register') ? 'block' : 'warn', status: 'fail', count: 1, baselinedCount: 0,
          items: [{ key: `k-${id}`, kind: 'Account', label: `item ${id}`, amount: '5000000.00' }],
        })),
      }),
    });
    renderDialog();
    for (const id of ids) {
      const row = await screen.findByTestId(`close-check-${id}`);
      expect(i18n.exists(`settings:fiscal.checklist.checks.${id}.hint`)).toBe(true);
      expect(within(row).getByText(i18n.t(`settings:fiscal.checklist.checks.${id}.title`), { exact: false })).toBeInTheDocument();
    }
  });

  it('labels a check it does not know by its id', async () => {
    get.mockResolvedValue({
      data: list({
        canClose: false,
        blocking: 1,
        checks: [{ id: 'no-such-check', severity: 'block', status: 'fail', count: 1, baselinedCount: 0, items: [{ key: 'x', kind: 'Item', label: 'Beras' }] }],
      }),
    });
    renderDialog();
    const row = await screen.findByTestId('close-check-no-such-check');
    expect(within(row).getByText(/no-such-check/)).toBeInTheDocument();
  });

  it('labels the inventory vs GL check and its notes in the user language', async () => {
    get.mockResolvedValue({
      data: list({
        canClose: false,
        blocking: 1,
        warnings: 1,
        checks: [
          {
            id: 'inventory-vs-gl', severity: 'block', status: 'fail', count: 1, baselinedCount: 0,
            items: [{ key: 'Account:a1', kind: 'Account', label: '1.4.1 Persediaan Bahan Baku', amount: '1000000.00' }],
          },
          {
            id: 'inventory-vs-gl-notes', severity: 'warn', status: 'fail', count: 1, baselinedCount: 0,
            items: [{ key: 'Account:a2', kind: 'ValuationBaseline', label: '1.4.2 Persediaan Barang Jadi', date: '2097-01-01' }],
          },
        ],
      }),
    });
    renderDialog();
    const block = await screen.findByTestId('close-check-inventory-vs-gl');
    expect(within(block).getByText(i18n.t('settings:fiscal.checklist.checks.inventory-vs-gl.title'), { exact: false })).toBeInTheDocument();
    expect(within(block).getByText('1.4.1 Persediaan Bahan Baku')).toBeInTheDocument();
    const notes = screen.getByTestId('close-check-inventory-vs-gl-notes');
    expect(notes.className).toMatch(/warning/);
    expect(within(notes).getByText(i18n.t('settings:fiscal.checklist.checks.inventory-vs-gl-notes.title'), { exact: false })).toBeInTheDocument();
    expect(within(notes).queryByText(/inventory-vs-gl-notes/)).not.toBeInTheDocument();
  });

  it('shows a missing system-account role in the user language, not the server label', async () => {
    get.mockResolvedValue({
      data: list({
        canClose: false,
        blocking: 1,
        checks: [{
          id: 'system-accounts', severity: 'block', status: 'fail', count: 1, baselinedCount: 0,
          items: [{ key: 'CURRENT_PROFIT', kind: 'SystemAccountRole', label: 'Laba Tahun Berjalan' }],
        }],
      }),
    });
    await i18n.changeLanguage('en');
    try {
      renderDialog();
      const row = await screen.findByTestId('close-check-system-accounts');
      expect(within(row).getByText('Current Year Profit')).toBeInTheDocument();
      expect(within(row).queryByText('Laba Tahun Berjalan')).not.toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('id');
    }
  });
});
