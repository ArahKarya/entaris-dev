// E4-R13 (S-34): the payment form lists every open invoice of the chosen party from
// GET /parties/:id/open-invoices, not the first page of the invoice list, so a Customer with more than
// 50 open invoices sees all of them and the balance without an invoice is not overstated.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get, post } }));

// Native selects instead of the Radix/cmdk picker, labelled by their placeholder.
vi.mock('./purchase-cash/OptionPicker', () => ({
  OptionPicker: ({ value, onChange, options, placeholder }: any) => (
    <select aria-label={placeholder} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">-</option>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

// 60 open invoices of 1.000 each, plus 5.000 of opening receivable without an invoice.
const OPEN = Array.from({ length: 60 }, (_, i) => ({
  id: `si-${i + 1}`,
  invoiceNumber: `SI-231001-${String(i + 1).padStart(4, '0')}`,
  date: '2310-01-15',
  outstanding: '1000',
}));
const customer = { id: 'c1', name: 'PT Pelanggan Setia', partyType: 'Customer', receivableOutstanding: 65_000 };
vi.mock('@/hooks/usePartyPicker', () => ({
  usePartyPicker: ({ selectedId }: { selectedId?: string | null }) => ({
    pickerProps: { options: [{ value: customer.id, label: customer.name }], onSearchChange: () => {}, loading: false },
    options: [],
    parties: [customer],
    selectedParty: selectedId === customer.id ? customer : null,
    total: 1,
    isLoading: false,
  }),
}));

import PaymentModal from './PaymentModal';

const tf = i18n.getFixedT(null, 'finance') as unknown as (key: string, opts?: Record<string, unknown>) => string;

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === `/parties/${customer.id}/open-invoices`) return { data: { data: OPEN, total: OPEN.length } };
    return { data: { data: [] } };
  });
});

describe('PaymentModal open invoices', () => {
  it('reads every open invoice of the side from the party endpoint; the 55th is listed and the opening rest is right', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} defaultType="Receive" /></QueryClientProvider>);

    fireEvent.change(screen.getByLabelText(tf('paymentModal.choose')), { target: { value: customer.id } });

    const list = await screen.findByRole('region', { name: tf('paymentModal.openInvoicesList') });
    await waitFor(() => expect(within(list).getAllByText(/^SI-231001-/)).toHaveLength(60));
    expect(within(list).getByText(/SI-231001-0055/)).toBeTruthy();
    expect(get).toHaveBeenCalledWith(`/parties/${customer.id}/open-invoices`, { params: { side: 'sales' } });
    expect(get).not.toHaveBeenCalledWith('/sales/invoices', expect.anything());
    // 65.000 receivable - 60.000 on invoices = 5.000 without an invoice.
    expect(screen.getByText((_, el) => el?.tagName === 'SPAN' && /5\.000/.test(el.textContent ?? '') && el.className === 'num')).toBeTruthy();
  });

  it('asks the purchase side for a Supplier payment', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><PaymentModal isOpen onClose={vi.fn()} defaultType="Pay" /></QueryClientProvider>);
    fireEvent.change(screen.getByLabelText(tf('paymentModal.choose')), { target: { value: customer.id } });
    await waitFor(() => expect(get).toHaveBeenCalledWith(`/parties/${customer.id}/open-invoices`, { params: { side: 'purchase' } }));
  });
});
