// Audit #15: the payment a refund gives back is searched on the server by party and number.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get, post } }));
vi.mock('./deposit-settle/access', () => ({ canRefundDepositCash: () => true }));
const customers = [{ id: 'c1', name: 'PT Pelanggan' }, { id: 'c2', name: 'PT Lain' }];
vi.mock('@/hooks/usePartyPicker', () => ({
  usePartyPicker: () => ({
    pickerProps: { options: customers.map((c) => ({ value: c.id, label: c.name })), onSearchChange: () => {}, loading: false },
    options: [], parties: [], selectedParty: null, total: 2, isLoading: false,
  }),
}));

import PaymentModal from './PaymentModal';

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

const receipts = [
  { id: 'r1', paymentNumber: 'PAY-202501-0007', partyId: 'c1', status: 'Submitted', paymentType: 'Receive', amount: '10000000.00', date: '2026-01-07' },
];
const deposits = [{ id: 'd1', paymentNumber: 'UM-202502-0001', partyId: 'c1', status: 'Submitted', remaining: '500000.00', date: '2026-02-01' }];
let paymentsFail: boolean;
beforeEach(() => {
  paymentsFail = false;
  get.mockReset();
  get.mockImplementation(async (url: string, config?: { params?: Record<string, string> }) => {
    const p = config?.params ?? {};
    if (url === '/payments') {
      if (paymentsFail) throw new Error('Network Error');
      const data = receipts.filter((r) => r.partyId === p.partyId && r.paymentType === p.paymentType && r.status === p.status && (!p.search || r.paymentNumber.includes(p.search)));
      return { data: { data, total: data.length } };
    }
    if (url === '/customer-deposits') return { data: { data: deposits.filter((r) => r.partyId === p.partyId) } };
    if (url === '/payments/r1') return { data: { id: 'r1', refundable: { unallocated: '10000000.00', invoices: [], openings: [], total: '10000000.00' } } };
    return { data: { data: [] } };
  });
});

async function choose(field: string | RegExp, option: RegExp) {
  fireEvent.click(await screen.findByRole('combobox', { name: field }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}
const PARTY = /^(Customer|Pelanggan)/;
const SOURCE = /^Pembayaran Asal/;

function open() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} defaultType="CustomerRefund" /></QueryClientProvider>);
}

describe('PaymentModal refund source', () => {
  it('finds receipts and deposits of the party by number, whatever their age', async () => {
    open();
    await choose(PARTY, /PT Pelanggan/);
    fireEvent.click(await screen.findByRole('combobox', { name: SOURCE }));
    expect(await screen.findByRole('option', { name: /PAY-202501-0007/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /UM-202502-0001/ })).toBeInTheDocument();

    const search = screen.getByPlaceholderText('Cari…');
    fireEvent.change(search, { target: { value: 'PAY-9' } });
    expect(await screen.findByText('Tidak ditemukan.')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '202501' } });
    fireEvent.click(await screen.findByRole('option', { name: /PAY-202501-0007/ }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: SOURCE })).toHaveTextContent('PAY-202501-0007'));
    expect(get).toHaveBeenCalledWith('/payments', { params: { partyId: 'c1', paymentType: 'Receive', status: 'Submitted', search: '202501', limit: 50 } });
  });

  it('speaks of a refund, not of a payable (77)', async () => {
    open();
    await choose(PARTY, /PT Pelanggan/);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/parties/c1/open-invoices', expect.anything()));
    expect(screen.getByLabelText('Jumlah refund (Rp)')).toBeInTheDocument();
    expect(await screen.findByText('Pilih sumber refund.')).toBeInTheDocument();
    expect(screen.queryByText(/Tidak ada hutang/)).toBeNull();
  });

  it('forgets the source when the party changes, and says when a party has none', async () => {
    open();
    await choose(PARTY, /PT Pelanggan/);
    await choose(SOURCE, /PAY-202501-0007/);
    await choose(PARTY, /PT Lain/);
    expect(await screen.findByText('Belum ada pembayaran yang bisa dikembalikan untuk pihak ini.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: SOURCE })).toHaveTextContent('Pilih pembayaran asal');
  });

  it('says when the list did not load', async () => {
    paymentsFail = true;
    open();
    await choose(PARTY, /PT Pelanggan/);
    expect(await screen.findByText(/Daftar dokumen gagal dimuat/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Coba lagi' })).toBeInTheDocument();
  });
});
