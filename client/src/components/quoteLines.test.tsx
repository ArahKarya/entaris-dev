import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import ProformaModal from './ProformaModal';
import QuotationModal from './QuotationModal';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  for (const m of [get, post, put]) m.mockReset();
  get.mockResolvedValue({ data: { data: [] } });
  put.mockResolvedValue({ data: { id: 'doc-1' } });
});

const line = { itemName: 'Beras Medium', itemType: 'product' as const, inventoryItemId: 'inv-1', quantity: 600, unit: 'Kg', rate: 1000 };
const target = { id: 'doc-1', partyId: 'cust-1', date: '2026-10-14', validUntil: '2026-10-30', items: [line] };

// Audit #3: a line whose item was forgotten was left out while the message said "saved".
describe.each([['Penawaran', QuotationModal], ['Proforma', ProformaModal]] as const)('%s: a line without an item', (_name, Modal) => {
  const show = () => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Modal isOpen onClose={vi.fn()} editTarget={target} />
    </QueryClientProvider>,
  );
  const addRow = () => fireEvent.click(screen.getByRole('button', { name: /^Tambah (Baris|Item)/i }));
  const save = () => fireEvent.click(screen.getByRole('button', { name: /^Simpan|^Perbarui/ }));

  it.each([
    ['quantity', /^(Qty|Jumlah|Kuantitas)/i, '400'],
    ['discount', /^Diskon/i, '5'],
    ['PPN', /^PPN/i, '11'],
    ['PPh', /^PPh/, '2'],
  ])('with only a %s stops the save', async (_field, label, value) => {
    show();
    await screen.findByRole('dialog');
    addRow();
    fireEvent.change(screen.getAllByLabelText(label)[1], { target: { value } });
    save();
    expect(await screen.findByText(/^Baris 2: isi /)).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });

  it('left untouched, or as an untouched service, is skipped', async () => {
    show();
    await screen.findByRole('dialog');
    addRow();
    addRow();
    fireEvent.click(screen.getAllByRole('button', { name: /^Jasa/ })[2]);
    save();
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][1].items).toHaveLength(1);
  });
});
