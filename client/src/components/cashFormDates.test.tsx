// UI/UX audit 28: the cash and purchase forms ask once about a date in the future or long ago, as the
// payment dialog does, and save only after the answer.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/permissions', () => ({ cap: () => false, can: () => true }));
vi.mock('@/lib/date', async (orig) => ({ ...(await orig<typeof import('@/lib/date')>()), todayLocal: () => '2026-12-25' }));

// Native selects instead of the cmdk pickers, labelled by their placeholder.
const NativePicker = ({ value, onChange, options, placeholder }: any) => (
  <select aria-label={placeholder} value={value} onChange={(e) => onChange(e.target.value)}>
    <option value="">-</option>
    {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
  </select>
);
vi.mock('./purchase-cash/OptionPicker', () => ({ OptionPicker: (p: any) => <NativePicker {...p} /> }));
vi.mock('./overlays/ComboboxField', () => ({ ComboboxField: (p: any) => <NativePicker {...p} /> }));
vi.mock('@/hooks/usePartyPicker', () => ({
  usePartyPicker: () => ({
    pickerProps: { options: [{ value: 'p1', label: 'PT A' }], onSearchChange: () => {}, loading: false },
    options: [], parties: [], selectedParty: null, total: 1, isLoading: false,
  }),
}));

import ExpenseModal from './ExpenseModal';
import BulkExpenseModal from './BulkExpenseModal';
import TransferModal from './TransferModal';
import VendorDepositModal from './VendorDepositModal';
import CustomerDepositModal from './CustomerDepositModal';
import GoodsReceiptModal from './GoodsReceiptModal';
import PurchaseReturnModal from './PurchaseReturnModal';
import JournalEntryModal from './JournalEntryModal';

const ACCOUNTS = [
  { id: 'exp', accountNumber: '6.16', name: 'Beban', accountType: 'EXPENSE', isGroup: false },
  { id: 'cash', accountNumber: '1.1.1', name: 'Kas', accountType: 'ASSET', isGroup: false },
  { id: 'bank', accountNumber: '1.1.3', name: 'Bank', accountType: 'ASSET', isGroup: false },
];
const RETURN_SOURCE = {
  source: {
    kind: 'invoice', id: 'pi-1', number: 'PI-1', status: 'Submitted', date: '2026-11-10', earliestReturnDate: '2026-11-12', outstanding: 1000,
    supplier: { id: 'p1', name: 'PT A' }, blockedCode: null,
  },
  lines: [{
    purchaseInvoiceItemId: 'pii-1', goodsReceiptItemId: 'gri-1', sttNumber: 'STT-1', itemName: 'Gabah', inventoryItemId: 'i1', warehouseId: 'w1',
    warehouseName: 'Gudang', unit: 'kg', quantity: 10, billedQty: 0, alreadyReturned: 0, remaining: 10, apUnitValue: 5, blockedCode: null, invoices: [],
  }],
};
let openingCutover: { day: string } | null = null;

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  openingCutover = null;
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: { id: 'new-1' } });
  get.mockImplementation(async (url: string, config?: { params?: { rule?: string } }) => {
    if (url === '/coa/flat' && config?.params?.rule === 'manual_journal') return { data: ACCOUNTS };
    if (url === '/coa/flat') return { data: { data: config?.params?.rule ? ACCOUNTS.filter((a) => a.id !== 'exp') : ACCOUNTS } };
    if (url === '/coa') return { data: ACCOUNTS };
    if (url === '/settings/company') return { data: { openingCutover } };
    if (url.includes('/balance/')) return { data: { totalBalance: 0, data: [] } };
    if (url.startsWith('/inventory/items')) return { data: { data: [{ id: 'i1', code: 'GBH', name: 'Gabah', unit: 'Kg', averageCost: '5' }] } };
    if (url.startsWith('/warehouses')) return { data: [{ id: 'w1', name: 'Gudang', isActive: true }] };
    if (url.startsWith('/purchase/returns/eligible/')) return { data: RETURN_SOURCE };
    return { data: url.startsWith('/attachments') ? [] : { data: [] } };
  });
});

const show = (ui: ReactElement) =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const pick = async (label: string | RegExp, value: string) => {
  const select = await screen.findByLabelText(label);
  await waitFor(() => expect(within(select).getAllByRole('option', { hidden: true }).length).toBeGreaterThan(1));
  fireEvent.change(select, { target: { value } });
};
const type = async (placeholder: string | RegExp, value: string) => fireEvent.change(await screen.findByPlaceholderText(placeholder), { target: { value } });
const setDate = (value: string) => {
  const input = screen.getAllByDisplayValue('25/12/2026')[0];
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
};
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const PO = {
  id: 'po-1', partyId: 'p1', warehouseId: 'w1',
  items: [{ id: 'poi-1', inventoryItemId: 'i1', itemName: 'Gabah', unit: 'Kg', quantity: 10, qtyReceived: 0, estimatedRate: 5, discount: 0 }],
};

const FORMS: Array<{ name: string; ui: ReactElement; fill: () => Promise<void>; save: string | RegExp }> = [
  {
    name: 'expense', ui: <ExpenseModal isOpen onClose={vi.fn()} />, save: 'Simpan Pengeluaran',
    fill: async () => { await pick('Pilih Akun Pengeluaran', 'exp'); await pick('Pilih Akun Kas/Bank', 'cash'); await type('0', '1000'); },
  },
  {
    name: 'bulk expense', ui: <BulkExpenseModal isOpen onClose={vi.fn()} />, save: 'Simpan Semua (1)',
    fill: async () => { await pick('Pilih Akun Kas/Bank', 'cash'); await pick('Pilih Akun', 'exp'); await type(/^Baris #1/, 'Servis'); await type('0', '1000'); },
  },
  {
    name: 'transfer', ui: <TransferModal isOpen onClose={vi.fn()} />, save: 'Simpan Transfer',
    fill: async () => { await pick('Pilih Akun Asal', 'cash'); await pick('Pilih Akun Tujuan', 'bank'); await type('0', '1000'); },
  },
  {
    name: 'supplier deposit', ui: <VendorDepositModal isOpen onClose={vi.fn()} />, save: 'Simpan Uang Muka',
    fill: async () => { await pick('Pilih Supplier', 'p1'); await pick('Pilih Akun', 'cash'); await type('0', '1000'); },
  },
  {
    name: 'customer deposit', ui: <CustomerDepositModal isOpen onClose={vi.fn()} />, save: 'Simpan Uang Muka',
    fill: async () => {
      await pick('Pilih Customer', 'p1');
      await type('0', '1000');
      fireEvent.click(screen.getByRole('combobox', { name: /Akun Kas\/Bank/ }));
      fireEvent.click(await screen.findByRole('option', { name: /1\.1\.1/ }));
    },
  },
  {
    name: 'goods receipt', ui: <GoodsReceiptModal onClose={vi.fn()} initialPurchaseOrder={PO as any} />, save: 'Simpan STT',
    fill: async () => { await screen.findByLabelText(/Harga PO \/ satuan/); },
  },
  {
    name: 'purchase return', ui: <PurchaseReturnModal open prefill={{ kind: 'invoice', sourceId: 'pi-1' }} onClose={vi.fn()} />, save: 'Simpan Retur',
    fill: async () => { fireEvent.change(await screen.findByLabelText('Qty retur Gabah'), { target: { value: '1' } }); },
  },
  {
    name: 'manual journal', ui: <JournalEntryModal isOpen onClose={vi.fn()} />, save: 'Posting ke Buku Besar',
    fill: async () => {
      await type('Keterangan transaksi', 'Sewa');
      fireEvent.change(screen.getByLabelText('Debit baris 1'), { target: { value: '1000' } });
      fireEvent.change(screen.getByLabelText('Kredit baris 2'), { target: { value: '1000' } });
    },
  },
];

describe('unusual dates in the cash and purchase forms (28)', { timeout: 30_000 }, () => {
  it.each(FORMS)('$name: a date next year is asked about before it is saved', async ({ ui, fill, save }) => {
    show(ui);
    await fill();
    setDate('24/12/2027');
    press(save);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Periksa sebelum menyimpan.*24 Des 2027 belum terjadi \(hari ini 25 Des 2026\)/);
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sudah benar, simpan' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ date: '2027-12-24' });
  });

  it.each(FORMS)('$name: today is saved at once', async ({ ui, fill, save }) => {
    show(ui);
    await fill();
    press(save);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('an opening deposit on an old cut-over date is not asked about', async () => {
    openingCutover = { day: '2025-01-01' };
    show(<VendorDepositModal isOpen onClose={vi.fn()} />);
    await pick('Pilih Supplier', 'p1');
    await type('0', '1000');
    fireEvent.click(screen.getByRole('checkbox'));
    await screen.findByDisplayValue('01/01/2025');
    press('Simpan Uang Muka');
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toMatchObject({ date: '2025-01-01', isOpeningBalance: true });
  });
});
