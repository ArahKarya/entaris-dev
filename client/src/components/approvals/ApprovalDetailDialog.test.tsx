import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(async () => ({ data: [] })), post: vi.fn(async () => ({ data: {} })) }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

import { MemoryRouter } from 'react-router-dom';
import { ApprovalDetailDialog } from './ApprovalDetailDialog';
import { AiToolApprovalSummary } from './AiToolApprovalSummary';
import { approvalLabels } from './approval-utils';
import type { ApprovalRequest } from '../ApprovalPanel';
import type { DecisionAccess } from './decision-access';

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

function renderDialog(request: ApprovalRequest, detailCtx: unknown = null, decision: DecisionAccess = { kind: 'decide' }, onApprove = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ApprovalDetailDialog
        request={request}
        onClose={vi.fn()}
        decision={decision}
        currentUserId="u2"
        detailCtx={detailCtx}
        detailCtxLoading={false}
        partyName={approvalLabels(detailCtx as never, false).partyName}
        warehouseMap={{}}
        machineMap={{}}
        itemName={() => 'Item'}
        itemUnit={() => 'kg'}
        onRun={vi.fn()}
          onReject={vi.fn()}
        onRevision={vi.fn()}
        onApprove={onApprove}
      />
    </QueryClientProvider>,
  );
}

describe('ApprovalDetailDialog: production run negative-stock bypass', () => {
  it('shows the bypass and its reason', () => {
    renderDialog(run({ allowNegativeStock: true, negativeStockReason: 'Stok fisik sudah dihitung ulang' }));
    expect(screen.getByText(/Izin stok minus/)).toBeInTheDocument();
    expect(screen.getByText('Stok fisik sudah dihitung ulang')).toBeInTheDocument();
  });

  it('shows nothing when the run does not ask for it', () => {
    renderDialog(run({ allowNegativeStock: false, negativeStockReason: 'tidak dipakai' }));
    expect(screen.queryByText(/Izin stok minus/)).not.toBeInTheDocument();
    expect(screen.queryByText('tidak dipakai')).not.toBeInTheDocument();
  });
});

describe('ApprovalDetailDialog: production run for a Customer (step 12, rule 21)', () => {
  it('names the Customer whose goods the run processes, and nobody for a run of our own', () => {
    const { unmount } = renderDialog(run({ consignmentOwnerId: 'cust-x' }), { party: { id: 'cust-x', name: 'Customer X' } });
    expect(screen.getByText('Jasa maklon untuk Customer:').parentElement).toHaveTextContent('Customer X');
    unmount();
    renderDialog(run({}));
    expect(screen.queryByText('Jasa maklon untuk Customer:')).not.toBeInTheDocument();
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
          decision={{ kind: 'decide' }}
          currentUserId="u2"
          detailCtx={detailCtx}
          detailCtxLoading={false}
          partyName={() => 'Supplier A'}
          warehouseMap={{}}
          machineMap={{}}
          itemName={() => 'Item'}
          itemUnit={() => 'kg'}
          onRun={vi.fn()}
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

describe('ApprovalDetailDialog: purchase invoice line accounts (E5-R10)', () => {
  const invoice = (payload: Record<string, unknown>): ApprovalRequest => ({
    ...run({}),
    documentType: 'PurchaseInvoice',
    payload: { date: '2026-05-04', partyId: 'sup-1', ...payload },
  });
  const ctx = { accounts: { 'acc-6': { accountNumber: '6.1.4', name: 'Beban Pemeliharaan Mesin' }, 'acc-9': { accountNumber: '6.9', name: 'Beban Lain-lain' } } };

  it('shows the account of a service line, the landed mark, and the account of biayaLain', () => {
    renderDialog(invoice({
      biayaLain: 25000,
      biayaLainAccountId: 'acc-9',
      items: [
        { itemName: 'Servis mesin', quantity: 1, rate: 5000000, accountId: 'acc-6' },
        { itemName: 'Angkut', quantity: 1, rate: 3000000, isLandedCost: true },
      ],
    }), ctx);
    expect(screen.getByText('Akun: 6.1.4 · Beban Pemeliharaan Mesin')).toBeInTheDocument();
    expect(screen.getByText('Biaya perolehan (dibagi ke baris STT)')).toBeInTheDocument();
    expect(screen.getByText('Akun: 6.9 · Beban Lain-lain')).toBeInTheDocument();
  });

  it('warns about a line without item and without account', () => {
    renderDialog(invoice({ items: [{ itemName: 'Servis mesin', quantity: 1, rate: 5000000 }] }), ctx);
    expect(screen.getByText(/Servis mesin: tanpa barang dan belum memilih akun/)).toBeInTheDocument();
  });
});

describe('ApprovalDetailDialog: purchase invoice partial billing (E5-R12)', () => {
  const invoice = (items: Record<string, unknown>[]): ApprovalRequest => ({
    ...run({}),
    documentType: 'PurchaseInvoice',
    payload: { date: '2026-05-04', partyId: 'sup-1', items },
  });
  // STT 1.000 kg of which 600 kg is billed by another invoice: 400 kg left.
  const ctx = {
    sttLines: {
      'gri-1': { sttNumber: 'STT-1', quantity: 1000, unbilledQty: 400, billingStatus: 'Partial', alreadyInvoiced: null },
    },
  };
  const line = (over: Record<string, unknown>) => ({ itemName: 'Gabah', unit: 'Kg', rate: 5000, goodsReceiptItemId: 'gri-1', ...over });

  it('shows the remainder and the mode, without a warning when the closing billing takes the remainder', () => {
    renderDialog(invoice([line({ quantity: 400, timbanganDiterima: 400, billingMode: 'final' })]), ctx);
    expect(screen.getByText(/sisa 400/)).toBeInTheDocument();
    expect(screen.getByText('Tagihan penutup')).toBeInTheDocument();
    expect(screen.queryByText(/≠ STT/)).not.toBeInTheDocument();
  });

  it('lets a partial billing stay below the remainder', () => {
    renderDialog(invoice([line({ quantity: 150, timbanganDiterima: 150, billingMode: 'partial' })]), ctx);
    expect(screen.getByText('Tagihan bertahap')).toBeInTheDocument();
    expect(screen.queryByText(/melebihi sisa/)).not.toBeInTheDocument();
  });

  it('warns when a partial billing is above the remainder, and a closing billing that does not add up', () => {
    renderDialog(invoice([line({ quantity: 500, timbanganDiterima: 500, billingMode: 'partial' })]), ctx);
    expect(screen.getByText(/tagihan bertahap 500 melebihi sisa belum ditagih 400/)).toBeInTheDocument();
  });

  it('measures an old payload without mode as the closing billing against the remainder', () => {
    renderDialog(invoice([line({ quantity: 1000, timbanganDiterima: 1000 })]), ctx);
    expect(screen.getByText(/diterima 1\.000 \+ refaksi 0 ≠ STT 400/)).toBeInTheDocument();
  });
});

describe('ApprovalDetailDialog: who decides (E7-R2)', () => {
  const po: ApprovalRequest = { ...run({}), id: 'r9', documentType: 'PurchaseOrder', amount: 80_000_000, payload: {} };

  it('shows no decision on the user\'s own request', () => {
    renderDialog(po, null, { kind: 'own' });
    expect(screen.queryByRole('button', { name: /Setuju/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Tolak/ })).not.toBeInTheDocument();
    expect(screen.getByText('Pengajuan Anda: diputus oleh orang lain.')).toBeInTheDocument();
  });

  it('names the role a request waits for', () => {
    renderDialog(po, null, { kind: 'otherRole', requiredRole: 'Direktur' });
    expect(screen.queryByRole('button', { name: /Setuju/ })).not.toBeInTheDocument();
    expect(screen.getByText('Menunggu keputusan peran Direktur.')).toBeInTheDocument();
  });

  it('lets a super-admin approve their own request only with a reason of >= 10 characters', () => {
    const onApprove = vi.fn();
    renderDialog(po, null, { kind: 'selfWithReason' }, onApprove);
    const approve = screen.getByRole('button', { name: /Setuju/ });
    expect(approve).toBeDisabled();
    const reason = screen.getByLabelText('Alasan menyetujui pengajuan sendiri');
    fireEvent.change(reason, { target: { value: 'mendesak' } });
    expect(approve).toBeDisabled();
    fireEvent.change(reason, { target: { value: ' Belum ada penyetuju kedua ' } });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    expect(onApprove).toHaveBeenCalledWith('r9', 'Belum ada penyetuju kedua');
  });
});

describe('ApprovalDetailDialog: sales return', () => {
  const request: ApprovalRequest = {
    ...run({}), id: 'r10', documentType: 'SalesReturn', amount: 71_920,
    payload: { date: '2026-05-04', salesInvoiceId: 'si1', items: [{ salesInvoiceItemId: 'l1', quantity: 8 }] },
  };
  const values = {
    grossAmount: '72000.00', adjustment: '-2000.00', subtotal: '70000.00', taxAmount: '7920.00', pphAmount: '0.00', totalReturn: '77920.00',
    arReduce: '77920.00', credit: '0.00',
  };
  const view = { invoiceNumber: 'SI-1', customerName: 'Toko Makmur', reason: 'Rusak', lines: [{ itemName: 'Beras', quantity: 8, unit: 'kg', restock: true, warehouse: 'Gudang A', deliveredFrom: null, total: '77920.00' }], values, problem: null };

  it('shows Customer, goods, quantity and the server figures, not the purchase invoice view', () => {
    renderDialog(request, { salesReturn: view });
    expect(screen.getByText('Toko Makmur')).toBeInTheDocument();
    expect(screen.getByText('Beras')).toBeInTheDocument();
    expect(screen.getByText(/^8 kg/)).toBeInTheDocument();
    expect(screen.getAllByText(/77\.920/).length).toBeGreaterThan(0);
    // The value moved since it was submitted.
    expect(screen.getByText(/Nilai saat diajukan: .*71\.920/)).toBeInTheDocument();
    expect(screen.queryByText(/Hutang Berjalan Supplier|Item Invoice/)).not.toBeInTheDocument();
  });

  it('names the warehouse the goods go back into, and warns when they left another one', () => {
    const { unmount } = renderDialog(request, { salesReturn: view });
    expect(screen.getByText('Masuk stok lagi: Gudang A')).toBeInTheDocument();
    expect(screen.queryByText(/Berbeda dari gudang asal/)).not.toBeInTheDocument();
    unmount();
    renderDialog(request, { salesReturn: { ...view, lines: [{ ...view.lines[0], warehouse: 'Gudang B', deliveredFrom: 'Gudang A' }] } });
    expect(screen.getByText('Masuk stok lagi: Gudang B')).toBeInTheDocument();
    expect(screen.getByText('Berbeda dari gudang asal barang: Gudang A')).toBeInTheDocument();
  });

  it('says why approving would be refused, and says so when nothing could be loaded', () => {
    const { unmount } = renderDialog(request, { salesReturn: { ...view, values: null, problem: 'Invoice sudah dibatalkan, tidak bisa diretur.' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Invoice sudah dibatalkan');
    unmount();
    renderDialog(request, { salesReturn: null });
    expect(screen.getByText(/tidak bisa dimuat/)).toBeInTheDocument();
  });
});

describe('AiToolApprovalSummary: passed on to the approval of the document', () => {
  it('links the request that is still to be decided', () => {
    render(<MemoryRouter><AiToolApprovalSummary status="Approved" payload={{ tool: 'do_create', result: { status: 202, approvalId: 'r11' } }} /></MemoryRouter>);
    expect(screen.getByText(/Diteruskan ke persetujuan dokumen/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Buka pengajuan dokumen' })).toHaveAttribute('href', '/approvals?request=r11');
  });

  it('says nothing about it when the document was made', () => {
    render(<MemoryRouter><AiToolApprovalSummary status="Approved" payload={{ tool: 'do_create', result: { status: 201 } }} /></MemoryRouter>);
    expect(screen.queryByText(/Diteruskan ke persetujuan dokumen/)).not.toBeInTheDocument();
  });
});

describe('ApprovalDetailDialog: files on the request (13.F2)', () => {
  it('lists them for every type of document, and says nothing when there are none', () => {
    const { unmount } = renderDialog(run({}), { requestAttachments: [{ id: 'f-1' }] });
    expect(screen.getByText('Lampiran permintaan')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/attachments/approval_request/r1');
    unmount();
    renderDialog(run({}), { requestAttachments: [] });
    expect(screen.queryByText('Lampiran permintaan')).not.toBeInTheDocument();
  });
});

describe('ApprovalDetailDialog: values set by hand and stock counts (step 12)', () => {
  it('shows how far a typed HPP is below the calculation, on a new run and on an edit', () => {
    const lowered = { _hpp: { variance: '100000.00' }, hppOverrideReason: 'Hasil lembap, dijual grade B' };
    renderDialog(run(lowered));
    expect(screen.getByText(/HPP di bawah hitungan sistem: Rp\s?100\.000 masuk Varians Produksi\./)).toBeInTheDocument();
    expect(screen.getByText('Alasan: Hasil lembap, dijual grade B')).toBeInTheDocument();
    renderDialog({ ...run(lowered), documentType: 'ProductionRunEdit' });
    expect(screen.getAllByText(/HPP di bawah hitungan sistem/)).toHaveLength(2);
  });

  it('says nothing about an HPP at the calculated cost', () => {
    renderDialog(run({ _hpp: { variance: '0.00' } }));
    expect(screen.queryByText(/HPP di bawah hitungan sistem/)).not.toBeInTheDocument();
  });

  it('lists the differing lines of a count with limit, value and reason', () => {
    renderDialog({ ...run({}), documentType: 'StockOpname', payload: { date: '2026-05-04', _preview: { warehouseName: 'Gudang A', countedLines: 2, lines: [{
      itemId: 'a', itemName: 'Gabah', unit: 'kg', systemStock: '10000', actualStock: '9100', difference: '-900', ratePct: '6', limitQty: '600', aboveQty: '-300', value: '450000', reason: 'Karung rusak karena bocor',
    }] } } });
    expect(screen.getByText('Gudang A: 2 baris dihitung, 1 berselisih.')).toBeInTheDocument();
    expect(screen.getByText('Batas wajar 6%: 600 kg. Di atas batas: 300 kg.')).toBeInTheDocument();
    expect(screen.getByText('Alasan: Karung rusak karena bocor')).toBeInTheDocument();
  });
});
