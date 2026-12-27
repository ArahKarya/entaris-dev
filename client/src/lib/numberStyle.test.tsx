/** One number style per language on screens that mixed two (84, 86). */
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import i18n from '@/i18n';
import { TooltipProvider } from '@/components/ui/tooltip';
import { formatPercentRate } from './format';

const show = (ui: ReactElement) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <TooltipProvider><MemoryRouter>{ui}</MemoryRouter></TooltipProvider>
  </QueryClientProvider>,
);
const plain = (text: string | null) => (text ?? '').replace(/\u00a0/g, ' ');

beforeEach(() => { get.mockReset(); });
afterEach(async () => { await act(async () => { await i18n.changeLanguage('id'); }); });

const run = {
  id: 'r1', runNumber: 'PR-1', date: '2026-12-21T00:00:00.000Z', createdBy: { fullName: 'Ani' }, yieldPct: '60.5',
  items: [{ id: 'l1', lineType: 'Output', isByProduct: false, quantity: '2400', unitPrice: '11680.3654', item: { id: 'i', name: 'Beras', unit: 'Kg' } }],
};
const po = { poNumber: 'PO-1', date: '2026-12-24T00:00:00.000Z', items: [{ id: 'l1', itemName: 'Karung', quantity: 2, unit: 'pcs', estimatedRate: 1000, discount: '2.50', taxPct: '11.00', estimatedAmount: 1950 }] };

describe('English', () => {
  beforeEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

  it('the production run shows amounts and dates the English way', async () => {
    get.mockImplementation(async (url: string) => ({ data: url.includes('production-runs/r1') ? run : [] }));
    const { default: ProductionDetailDrawer } = await import('@/components/ProductionDetailDrawer');
    show(<ProductionDetailDrawer runId="r1" onClose={() => {}} />);
    await screen.findByText(/Dec 21, 2026/);
    expect(plain(document.body.textContent)).toContain('Rp 28,032,877');
    expect(plain(document.body.textContent)).not.toMatch(/Rp \d+\.\d{3}\.\d{3}/);
  });

  it('the approval detail shows the total of a purchase invoice the same way at the top and below', async () => {
    get.mockResolvedValue({ data: [] });
    const { ApprovalDetailDialog } = await import('@/components/approvals/ApprovalDetailDialog');
    const request = { id: 'r1', documentType: 'PurchaseInvoice', documentId: null, documentNumber: null, status: 'Pending', amount: 4_080_000, notes: null, requestedBy: 'u1', requester: { fullName: 'Ani', role: 'Staff' }, decidedAt: null, createdAt: '2026-12-27T01:00:00.000Z', payload: { date: '2026-12-27', partyId: 'p1', items: [{ itemName: 'Gabah', quantity: 600, rate: 6800, unit: 'Kg' }] } };
    const none = () => undefined;
    show(<ApprovalDetailDialog request={request as never} onClose={none} decision={{ kind: 'decide' }} currentUserId="u2" detailCtx={{ supplier: { openOutstanding: 20_250_000, depositBalance: 0, openInvoiceCount: 1 } } as never} detailCtxLoading={false} partyName={() => 'UD'} warehouseMap={{}} machineMap={{}} itemName={() => 'Gabah'} itemUnit={() => 'Kg'} onRun={none} onReject={none} onRevision={none} onApprove={none} />);
    const text = plain((await screen.findByRole('dialog')).textContent);
    expect(text).toContain('Rp 4,080,000');
    expect(text).toContain('Rp 6,800');
    expect(text).not.toMatch(/Rp \d+\.\d{3}/);
  });

  it('the yield chart names its months in English', async () => {
    get.mockResolvedValue({ data: { months: [{ month: '2026-10', avgYield: 61, runCount: 2 }], overallAvg: 61, latest: 61, deltaPct: 0 } });
    const { default: YieldTrendChart } = await import('@/components/widgets/YieldTrendChart');
    show(<YieldTrendChart />);
    expect(await screen.findByText('Oct')).toBeInTheDocument();
  });

  it('the payment block of an invoice has no Indonesian text', async () => {
    const { InvoiceStatusProgress } = await import('@/components/invoice-detail/InvoiceStatusProgress');
    show(<InvoiceStatusProgress isSales status="PartiallyPaid" isOverdue paidAmount={3000} grandTotal={10000} paidPct={30} outstanding={7000} paidFromCash={2000} paidFromDeposit={1000} />);
    expect(await screen.findByText('30% paid')).toBeInTheDocument();
    const text = plain(document.body.textContent);
    expect(text).toContain('Outstanding: Rp 7,000');
    expect(text).toContain('Cash/Bank: Rp 2,000');
    expect(text).toContain('Deposit: Rp 1,000');
    expect(text).toContain('Overdue');
    expect(text).not.toMatch(/terbayar|sisa|tunai|uang muka|jatuh tempo/i);
  });
});

describe('Indonesian', () => {
  it('a rate has a comma and no empty decimals', () => {
    expect(['11.00', 2.5, '0', null].map((v) => formatPercentRate(v))).toEqual(['11%', '2,5%', '0%', '—']);
  });

  it('HPP per produk: the margin of every row and the card', async () => {
    get.mockResolvedValue({ data: { items: [{ itemId: 'i', itemCode: 'B', itemName: 'Beras', totalQty: 1, totalRevenue: 10, totalCogs: 7, grossMargin: 3, marginPct: 27.3 }], summary: { totalRevenue: 10, totalCogs: 7, grossProfit: 3, grossMarginPct: 26.3 } } });
    const { default: HppReport } = await import('@/pages/reports/HppReport');
    show(<HppReport />);
    expect(await screen.findByText('26,3%')).toBeInTheDocument();
    expect(screen.getAllByText('27,3%').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/\d\.\d%/);
  });

  it('the purchase order in an approval: date and rates', async () => {
    get.mockResolvedValue({ data: po });
    const { default: Summary } = await import('@/components/PurchaseOrderApprovalSummary');
    show(<Summary poId="p1" />);
    expect(await screen.findByText('24 Des 2026')).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '2,5' })).toBeInTheDocument();
    expect(screen.queryByText('2026-12-24')).toBeNull();
  });
});
