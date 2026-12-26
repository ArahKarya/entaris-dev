/** A quotation from an inquiry opens filled in, and adds the prospect as Customer only when saved (UI audit 53). */
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

import QuotationModal from './QuotationModal';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

const inquiry = { id: 'inq-1', number: 'INQ-1', customerName: 'Toko Baru', itemsText: 'Beras 2 ton, kirim Senin' };

function open(target: object) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <QuotationModal isOpen onClose={vi.fn()} editTarget={{ inquiry, notes: 'Minta harga terbaik', items: [], ...target }} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  get.mockReset(); post.mockReset();
  get.mockImplementation(async (url: string) => (url.startsWith('/parties/') ? { data: { id: 'p1', name: 'PT Lama', partyType: 'Customer' } } : { data: { data: [], total: 0 } }));
  post.mockResolvedValue({ data: { id: 'q1' } });
});

it('shows the request and the new Customer, and sends the inquiry with the quotation', async () => {
  open({ partyId: '' });
  expect(await screen.findByDisplayValue('Minta harga terbaik')).toBeInTheDocument();
  expect(screen.getByText(/Beras 2 ton, kirim Senin/)).toBeInTheDocument();
  expect(screen.getByText(/Toko Baru belum ada di daftar mitra/)).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Customer' })).toHaveTextContent('Customer baru: Toko Baru');

  fireEvent.change(screen.getByLabelText('Nama item bebas baris 1'), { target: { value: 'Beras' } });
  fireEvent.change(screen.getByLabelText(/^Harga Satuan/), { target: { value: '12000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Simpan Draft' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0]!.slice(0, 2)).toMatchObject(['/quotations', { partyId: null, inquiryId: 'inq-1', items: [{ itemName: 'Beras' }] }]);
});

it('takes over the known Customer and the lines of the inquiry', async () => {
  open({ partyId: 'p1', items: [{ itemName: 'Dedak', quantity: 5, unit: 'Sak', rate: 9000 }] });
  expect(await screen.findByDisplayValue('Dedak')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Customer' })).toHaveTextContent('PT Lama'));
  expect(screen.queryByText(/belum ada di daftar mitra/)).not.toBeInTheDocument();
});
