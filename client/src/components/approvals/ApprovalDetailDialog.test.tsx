import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApprovalDetailDialog } from './ApprovalDetailDialog';
import type { ApprovalRequest } from '../ApprovalPanel';

// The approver only needs approval.decide, and approving runs the payload as is: a production run
// that asks for the negative-stock bypass must say so in the dialog.

const run = (payload: Record<string, unknown>): ApprovalRequest => ({
  id: 'r1',
  documentType: 'ProductionRun',
  documentId: null,
  documentNumber: null,
  status: 'Pending',
  amount: 100,
  payload: { date: '2026-05-04', inputs: [], outputs: [], ...payload },
  notes: null,
  requestedBy: 'u1',
  requester: { fullName: 'Staf Produksi', role: 'StaffProduksi' },
  decidedAt: null,
  createdAt: '2026-05-04T01:00:00.000Z',
});

function renderDialog(request: ApprovalRequest) {
  return render(
    <ApprovalDetailDialog
      request={request}
      onClose={vi.fn()}
      isAdmin
      currentUserId="u2"
      detailCtx={null}
      detailCtxLoading={false}
      partyName={() => '—'}
      warehouseMap={{}}
      machineMap={{}}
      itemName={() => 'Item'}
      itemUnit={() => 'kg'}
      onReject={vi.fn()}
      onRevision={vi.fn()}
      onApprove={vi.fn()}
    />,
  );
}

describe('ApprovalDetailDialog: production run negative-stock bypass', () => {
  it('shows the bypass and its reason', () => {
    renderDialog(run({ allowNegativeStock: true, negativeStockReason: 'Stok fisik sudah dihitung ulang' }));
    expect(screen.getByText(/Bypass stok minus/)).toBeInTheDocument();
    expect(screen.getByText('Stok fisik sudah dihitung ulang')).toBeInTheDocument();
  });

  it('shows nothing when the run does not ask for it', () => {
    renderDialog(run({ allowNegativeStock: false, negativeStockReason: 'tidak dipakai' }));
    expect(screen.queryByText(/Bypass stok minus/)).not.toBeInTheDocument();
    expect(screen.queryByText('tidak dipakai')).not.toBeInTheDocument();
  });
});

describe('ApprovalDetailDialog: purchase invoice above the PO (E5-R11)', () => {
  const invoice: ApprovalRequest = {
    ...run({}),
    id: 'r2',
    documentType: 'PurchaseInvoice',
    payload: { date: '2026-05-04', partyId: 'p1', items: [{ itemName: 'Gabah', quantity: 100, rate: 6300 }] },
  };

  function renderInvoice(detailCtx: unknown, onApprove = vi.fn()) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ApprovalDetailDialog
          request={invoice}
          onClose={vi.fn()}
          isAdmin
          currentUserId="u2"
          detailCtx={detailCtx}
          detailCtxLoading={false}
          partyName={() => 'Supplier A'}
          warehouseMap={{}}
          machineMap={{}}
          itemName={() => 'Item'}
          itemUnit={() => 'kg'}
          onReject={vi.fn()}
          onRevision={vi.fn()}
          onApprove={onApprove}
        />
      </QueryClientProvider>,
    );
    return onApprove;
  }

  it('asks for an approval note of >= 10 characters and passes it on approve', () => {
    const onApprove = renderInvoice({ piMatch: { noteRequired: true, minNoteLength: 10, variances: [{ kind: 'price' }] } });
    const approve = screen.getByRole('button', { name: /Setuju/ });
    expect(approve).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Catatan persetujuan'), { target: { value: 'ok' } });
    expect(approve).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Catatan persetujuan'), { target: { value: '  Harga pasar naik minggu ini ' } });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    expect(onApprove).toHaveBeenCalledWith('r2', 'Harga pasar naik minggu ini');
  });

  it('approves without a note when the match has no soft variance', () => {
    const onApprove = renderInvoice({ piMatch: { noteRequired: false, minNoteLength: 10, variances: [] } });
    expect(screen.queryByLabelText('Catatan persetujuan')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Setuju/ }));
    expect(onApprove).toHaveBeenCalledWith('r2', undefined);
  });
});
