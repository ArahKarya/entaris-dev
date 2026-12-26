import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GaBill } from './eam-bills';

const ACCOUNTS = [
  { id: 'exp', accountNumber: '6.7', name: 'Pemeliharaan Kendaraan', rootType: 'EXPENSE', isGroup: false },
  { id: 'prepaid', accountNumber: '1.5.2', name: 'Asuransi Dibayar Dimuka', rootType: 'ASSET', isGroup: false },
  { id: 'advance', accountNumber: '1.3', name: 'Uang Muka Pembelian', rootType: 'ASSET', isGroup: false },
  { id: 'cash', accountNumber: '1.1.1', name: 'Kas Kecil', rootType: 'ASSET', isGroup: false },
  { id: 'unmapped', accountNumber: '1.1.9', name: 'Kas Lain', rootType: 'ASSET', isGroup: false },
];
/** What GET /coa/flat?rule=... keeps on the server. */
const BY_RULE: Record<string, string[]> = { purchase_line: ['exp', 'prepaid'], payment_account: ['cash'] };

vi.mock('../../../lib/api', () => ({
  default: {
    get: vi.fn(async (url: string, config?: { params?: { rule?: string } }) => {
      const rule = config?.params?.rule;
      if (url === '/coa/flat') return { data: rule ? ACCOUNTS.filter((a) => BY_RULE[rule].includes(a.id)) : ACCOUNTS };
      if (url === '/system-accounts') return { data: { mappings: {} } };
      return { data: [] };
    }),
    post: vi.fn(),
  },
}));
// The picker's popover is not under test: list what it offers.
vi.mock('../../fixed-assets/AccountPicker', () => ({
  AccountPicker: ({ label, accounts, onChange }: { label: string; accounts: { id: string; accountNumber: string }[]; onChange: (id: string) => void }) => (
    <ul aria-label={label}>
      {accounts.map((a) => <li key={a.accountNumber}><button type="button" onClick={() => onChange(a.id)}>{a.accountNumber}</button></li>)}
    </ul>
  ),
}));

import api from '../../../lib/api';
import { todayLocal } from '../../../lib/date';
import { EamBillPayDialog } from './EamBillPayDialog';

const bill = (kind: GaBill['kind']): GaBill => ({
  kind, id: 'b1', ref: 'SVC-1', date: '2328-03-10', assetCode: 'V1', assetName: 'Mobil', description: 'Ganti oli',
  amount: 3_000_000, status: 'DONE', defaultAccountNumber: '6.7', journalEntry: null, purchaseInvoice: null,
});

function renderDialog(kind: GaBill['kind']) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <EamBillPayDialog bill={bill(kind)} onClose={vi.fn()} onSuccess={vi.fn()} />
    </QueryClientProvider>,
  );
}

const offered = (index: number) =>
  within(screen.getAllByRole('list')[index]).queryAllByRole('listitem').map((li) => li.textContent);

describe('EamBillPayDialog: akun jurnal service kendaraan (E7-R6)', () => {
  it('SERVICE_LOG JOURNAL hanya menawarkan akun beban dan akun yang dipetakan CASH', async () => {
    renderDialog('SERVICE_LOG');
    await waitFor(() => expect(offered(1)).toEqual(['1.1.1']));
    await waitFor(() => expect(offered(0)).toEqual(['6.7']));
  });

  it('SERVICE_LOG JOURNAL mengunci nilai dan tanggal ke service log', async () => {
    renderDialog('SERVICE_LOG');
    await waitFor(() => expect(offered(1)).toEqual(['1.1.1']));
    const amount = document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!;
    expect(amount.disabled).toBe(true);
    expect(amount.value.replace(/\D/g, '')).toBe('3000000');
  });

  it('MATERIAL_REQUEST JOURNAL membiarkan nilai diubah', async () => {
    renderDialog('MATERIAL_REQUEST');
    await waitFor(() => expect(offered(0)).toEqual(['6.7', '1.5.2']));
    expect(document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.disabled).toBe(false);
  });

  it('jenis lain juga hanya menawarkan akun kas yang dipetakan CASH, bukan awalan 1.1 (E2-R19)', async () => {
    renderDialog('MATERIAL_REQUEST');
    await waitFor(() => expect(offered(0)).toEqual(['6.7', '1.5.2']));
    await waitFor(() => expect(offered(1)).toEqual(['1.1.1']));
  });
});

const isoToTyped = (iso: string) => iso.split('-').reverse().join('/');
const amountInput = () => document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!;
const body = () => vi.mocked(api.post).mock.calls[0][1];

describe('EamBillPayDialog: tanggal bayar (14.29)', () => {
  it.each(['VEHICLE_TAX', 'MATERIAL_REQUEST'] as const)('%s terisi hari ini, bukan tanggal dokumennya', async (kind) => {
    renderDialog(kind);
    expect(await screen.findByDisplayValue(isoToTyped(todayLocal()))).toBeTruthy();
    expect(screen.queryByDisplayValue('10/03/2328')).toBeNull();
  });

  it('jatuh tempo pajak tampil sebagai keterangan', async () => {
    renderDialog('VEHICLE_TAX');
    expect((await screen.findByText(/Jatuh tempo pajak/)).textContent).toMatch(/10 Mar 2328/);
  });
});

describe('EamBillPayDialog: nominal lain dari tagihan (14.116)', () => {
  it('minta konfirmasi untuk nominal itu, dan mengirimnya ke server', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: {} });
    renderDialog('VEHICLE_TAX');
    await waitFor(() => expect(offered(1)).toEqual(['1.1.1']));
    fireEvent.click(within(screen.getAllByRole('list')[1]).getByText('1.1.1'));
    expect(screen.queryByRole('checkbox')).toBeNull();

    fireEvent.change(amountInput(), { target: { value: '1350000' } });
    expect(screen.getByRole('status').textContent).toMatch(/1\.350\.000.*3\.000\.000.*1\.650\.000/);
    fireEvent.click(screen.getByRole('button', { name: 'Posting Jurnal' }));
    expect(screen.getByRole('alert').textContent).toMatch(/nilai akhir/);
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox'));
    // Another amount has to be confirmed again.
    fireEvent.change(amountInput(), { target: { value: '1400000' } });
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Posting Jurnal' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(body()).toMatchObject({ amount: 1_400_000, confirmFinalAmount: true });
  });

  it('tidak bertanya bila nominalnya sama', async () => {
    vi.mocked(api.post).mockClear();
    renderDialog('VEHICLE_TAX');
    await waitFor(() => expect(offered(1)).toEqual(['1.1.1']));
    fireEvent.click(within(screen.getAllByRole('list')[1]).getByText('1.1.1'));
    fireEvent.click(screen.getByRole('button', { name: 'Posting Jurnal' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(body()).toMatchObject({ amount: 3_000_000 });
    expect(body()).not.toHaveProperty('confirmFinalAmount');
  });
});

describe('EamBillPayDialog: pesan salah (77)', () => {
  it('hilang begitu isiannya diperbaiki', async () => {
    renderDialog('VEHICLE_TAX');
    await waitFor(() => expect(offered(1)).toEqual(['1.1.1']));
    fireEvent.click(screen.getByRole('button', { name: 'Posting Jurnal' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/kas\/bank/);
    fireEvent.click(within(screen.getAllByRole('list')[1]).getByText('1.1.1'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
