import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { ApprovalDetailDialog } from './ApprovalDetailDialog';
import PurchaseOrderApprovalSummary from '../PurchaseOrderApprovalSummary';
import type { ApprovalRequest } from '../ApprovalPanel';

// Finding 37 (approval detail on a phone): the amount being decided, and quantity and value of each line, need no sliding.

const wrap = (node: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

function openInvoice(items: Record<string, unknown>[], detailCtx: unknown = null) {
  const request: ApprovalRequest = {
    id: 'r1', documentType: 'PurchaseInvoice', documentId: null, documentNumber: null, status: 'Pending', amount: 213000,
    payload: { date: '2026-12-01', partyId: 'p1', items }, notes: null, requestedBy: 'u1',
    requester: { fullName: 'Staf', role: 'Accountant' }, decidedAt: null, createdAt: '2026-12-01T01:00:00.000Z',
  };
  const none = vi.fn();
  wrap(
    <ApprovalDetailDialog
      request={request} onClose={none} decision={{ kind: 'decide' }} currentUserId="u2" detailCtx={detailCtx} detailCtxLoading={false}
      partyName={() => 'Supplier A'} warehouseMap={{}} machineMap={{}} itemName={() => 'Item'} itemUnit={() => 'kg'}
      onRun={none} onReject={none} onRevision={none} onApprove={none}
    />,
  );
}

describe('purchase invoice request', () => {
  it('names its grand total before the lines, and stacks quantity, price and subtotal under the item', () => {
    openInvoice([{ itemName: 'Servis', quantity: 3, unit: 'Unit', rate: 71000, isLandedCost: true }]);
    expect(screen.getByTestId('phone-total')).toHaveTextContent('Rp 213.000');
    const line = screen.getByTestId('phone-line-0');
    expect(line).toHaveTextContent('3 Unit × Rp 71.000');
    expect(line).toHaveTextContent('Rp 213.000');
  });

  it('shows no weighing column that is empty on every line', () => {
    openInvoice([{ itemName: 'Servis', quantity: 1, rate: 213000 }]);
    for (const name of ['STT', 'Mobil', 'KA %', 'Timb. Truk', 'Refaksi']) expect(screen.queryByRole('columnheader', { name })).not.toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Diterima' })).toBeInTheDocument();
  });

  it('keeps the weighing columns that have a value on some line', () => {
    openInvoice(
      [{ itemName: 'Gabah', quantity: 100, rate: 6000, timbanganTruk: 110, refaksi: 10, goodsReceiptItemId: 'g1' }, { itemName: 'Angkut', quantity: 1, rate: 1 }],
      { sttLines: { g1: { sttNumber: 'STT-9', quantity: 100 } } },
    );
    for (const name of ['STT', 'Timb. Truk', 'Refaksi']) expect(screen.getByRole('columnheader', { name })).toBeInTheDocument();
    for (const name of ['Mobil', 'KA %']) expect(screen.queryByRole('columnheader', { name })).not.toBeInTheDocument();
    expect(screen.getByTestId('phone-line-0')).toHaveTextContent('STT-9');
  });
});

describe('purchase order request', () => {
  it('stacks quantity and price under the item', async () => {
    get.mockResolvedValue({ data: {
      poNumber: 'PO-1', date: '2026-12-01', items: [{ id: 'i1', itemName: 'Gabah', quantity: 1500, unit: 'Kg', estimatedRate: 6000, discount: 5, taxPct: 11, estimatedAmount: 8550000 }],
    } });
    wrap(<PurchaseOrderApprovalSummary poId="po1" />);
    expect(await screen.findByTestId('phone-line-i1')).toHaveTextContent('1.500 Kg × Rp 6.000 · Disk % 5 · PPN % 11');
  });
});
