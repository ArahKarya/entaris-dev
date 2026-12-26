import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put: vi.fn() } }));
vi.mock('../lib/api', () => ({ default: { get, post, put: vi.fn() } }));

import PurchaseOrderModal, { type PurchaseOrderSource } from './PurchaseOrderModal';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

function renderModal(source?: PurchaseOrderSource) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PurchaseOrderModal onClose={() => {}} mode={source ? 'edit' : 'create'} source={source} />
    </QueryClientProvider>,
  );
}

const num = (s: string | null) => Number((s ?? '').replace(/[^\d,-]/g, '').replace(',', '.'));

describe('PurchaseOrderModal', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    get.mockImplementation((url: string) =>
      Promise.resolve({ data: url.startsWith('/approvals/check') ? { required: false } : [] }),
    );
  });

  it('computes line amount and footer totals live (discount, PPN, other costs)', () => {
    renderModal();
    fireEvent.change(screen.getByLabelText('Nama item baris 1'), { target: { value: 'Gabah' } });
    fireEvent.change(screen.getByLabelText('Qty baris 1'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Harga baris 1'), { target: { value: '100000' } });
    fireEvent.change(screen.getByLabelText('Diskon persen baris 1'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('PPN persen baris 1'), { target: { value: '11' } });
    fireEvent.change(screen.getByLabelText('Jumlah biaya lain'), { target: { value: '75000' } });

    expect(num(screen.getByTestId('po-subtotal').textContent)).toBe(1000000);
    // 950.000 + 104.500 PPN + 75.000 ongkir
    expect(num(screen.getByTestId('po-grand-total').textContent)).toBe(1129500);
  });

  it('shows field errors instead of submitting an empty PO', () => {
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /Simpan Draf/ }));
    expect(screen.getByText('Pilih Supplier atau centang "PO Umum".')).toBeTruthy();
    expect(screen.getByText('Minimal satu item dengan nama dan qty > 0.')).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });

  it('drops an error as soon as its field is corrected (77)', () => {
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /Simpan Draf/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /PO Umum/ }));
    expect(screen.queryByText('Pilih Supplier atau centang "PO Umum".')).toBeNull();
    fireEvent.change(screen.getByLabelText('Nama item baris 1'), { target: { value: 'Gabah' } });
    expect(screen.getAllByRole('alert')[0]).toHaveTextContent(/baris 1/i);
    fireEvent.change(screen.getByLabelText('Qty baris 1'), { target: { value: '10' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  describe('dates (28)', () => {
    const setDate = (label: RegExp, value: string) => {
      const field = screen.getByLabelText(label);
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
    };
    const fill = () => {
      post.mockResolvedValue({ data: { poNumber: 'PO-1' } });
      renderModal();
      fireEvent.click(screen.getByRole('checkbox', { name: /PO Umum/ }));
      fireEvent.change(screen.getByLabelText('Nama item baris 1'), { target: { value: 'Gabah' } });
      fireEvent.change(screen.getByLabelText('Qty baris 1'), { target: { value: '10' } });
    };
    const save = () => fireEvent.click(screen.getByRole('button', { name: /Simpan Draf/ }));

    it('refuses a delivery before the order, and asks about an old date', async () => {
      fill();
      setDate(/^Tanggal/, '10/02/2020');
      setDate(/Tgl Kirim|Diharapkan/, '01/02/2020');
      save();
      expect(screen.getByText('Tanggal kirim tidak boleh sebelum tanggal PO.')).toBeInTheDocument();
      setDate(/Tgl Kirim|Diharapkan/, '12/02/2020');
      expect(screen.queryByText('Tanggal kirim tidak boleh sebelum tanggal PO.')).toBeNull();
      save();
      expect(await screen.findByRole('alertdialog')).toHaveTextContent(/10 Feb 2020/);
      expect(post).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Sudah benar, simpan' }));
      await waitFor(() => expect(post.mock.calls[0]![1]).toMatchObject({ date: '2020-02-10', expectedDeliveryDate: '2020-02-12' }));
    });
  });

  describe('an inactive item (64)', () => {
    const items = [
      { id: 'on', code: 'GKP', name: 'Gabah', unit: 'Kg', isActive: true },
      { id: 'off', code: 'OLD', name: 'Karung lama', unit: 'Pcs', isActive: false },
    ];
    const line = { inventoryItemId: 'off', itemName: 'Karung lama', quantity: 5, unit: 'Pcs', estimatedRate: 1000, description: null };
    const draft = {
      id: 'po-1', poNumber: 'PO-1', status: 'Draft', date: '2026-12-01', partyId: null, expectedDeliveryDate: null, notes: null, terms: null,
      items: [line, { ...line, inventoryItemId: null, itemName: 'Lain' }],
    } as unknown as PurchaseOrderSource;
    beforeEach(() => {
      get.mockImplementation(async (url: string) => ({ data: url.startsWith('/inventory/items') ? items : url.startsWith('/approvals/check') ? { required: false } : [] }));
    });
    const open = (n: number) => fireEvent.click(screen.getByRole('combobox', { name: `Item persediaan baris ${n}` }));

    it('is not offered on a new line', async () => {
      renderModal();
      open(1);
      expect(await screen.findByRole('option', { name: /Gabah/ })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: /Karung lama/ })).not.toBeInTheDocument();
    });

    it('stays on the saved line that has it, and is not offered on the others', async () => {
      renderModal(draft);
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Item persediaan baris 1' })).toHaveTextContent('OLD · Karung lama'));
      open(2);
      expect(await screen.findByRole('option', { name: /Gabah/ })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: /Karung lama/ })).not.toBeInTheDocument();
    });
  });
});
