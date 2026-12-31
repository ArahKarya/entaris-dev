/** Billing state of a Surat Jalan in its drawer (step 12). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn() } }));
vi.mock('@/lib/permissions', () => ({ cap: () => true, can: () => true }));
vi.mock('./AttachmentPreview', () => ({ default: () => null }));
vi.mock('./AttachmentUpload', () => ({ default: () => null }));
vi.mock('./PDFDownloadButton', () => ({ default: () => null }));

import DeliveryOrderDetailDrawer from './DeliveryOrderDetailDrawer';

const line = { id: 'l-1', itemName: 'Beras', quantity: '100', unit: 'Kg', qtyInvoiced: '0', qtyReturnedUnbilled: '0', qtyClosed: '0' };
const base = {
  id: 'do-1', doNumber: 'DO-1', date: '2026-12-01T00:00:00.000Z', status: 'Submitted', noteType: 'SALES', billingStatus: 'Unbilled',
  partyId: 'p-1', customer: { id: 'p-1', name: 'PT Contoh Demo' }, invoice: null, invoices: [], items: [line],
};
async function open(more: Record<string, unknown>) {
  get.mockImplementation(async (url: string) => ({ data: url === '/delivery-orders/do-1' ? { ...base, ...more } : {} }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><DeliveryOrderDetailDrawer doId="do-1" onClose={() => undefined} /></MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText('Beras');
}
const buttons = () => ['Buat Invoice', 'Tagih Sisa', 'Retur', 'Ubah', 'Batalkan'].filter((name) => screen.queryByRole('button', { name }));

beforeEach(() => get.mockReset());

describe('DeliveryOrderDetailDrawer billing', () => {
  it('an unbilled sale can be billed, changed and cancelled', async () => {
    await open({});
    expect(screen.getByText('Belum Diinvoice')).toBeInTheDocument();
    expect(buttons()).toEqual(['Buat Invoice', 'Retur', 'Ubah', 'Batalkan']);
  });

  it('a note billed in part names every Invoice and only takes the next one', async () => {
    const invoices = [{ id: 'i-1', invoiceNumber: 'SI-1' }, { id: 'i-2', invoiceNumber: 'SI-2' }];
    await open({ billingStatus: 'Partial', invoice: invoices[0], invoices, items: [{ ...line, qtyInvoiced: '60' }] });
    expect(screen.getByText('Ditagih sebagian')).toBeInTheDocument();
    expect(screen.getByText('Ditagih di 2 Invoice')).toBeInTheDocument();
    expect([screen.getByText('SI-1'), screen.getByText('SI-2')]).toHaveLength(2);
    expect(screen.getByText('Ditagih 60')).toBeInTheDocument();
    expect(buttons()).toEqual(['Tagih Sisa', 'Retur']);
  });

  it('a sample shows its type and cannot be billed, but its goods can come back (screen check L7)', async () => {
    await open({ noteType: 'SAMPLE', billingStatus: 'NotBillable' });
    expect(screen.getByText('Sampel')).toBeInTheDocument();
    expect(screen.getByText('Tidak ditagih')).toBeInTheDocument();
    expect(buttons()).toEqual(['Retur', 'Ubah', 'Batalkan']);
  });

  it('a donation returned whole has nothing left to return', async () => {
    await open({ noteType: 'DONATION', billingStatus: 'NotBillable', items: [{ ...line, qtyReturnedUnbilled: '100' }] });
    expect(buttons()).not.toContain('Retur');
  });

  it('a sale whose goods went back with its old Invoice can only be cancelled', async () => {
    await open({ billingStatus: 'NotBillable' });
    expect(screen.getByText('Barang kembali ke stok')).toBeInTheDocument();
    expect(buttons()).toEqual(['Batalkan']);
  });
});
