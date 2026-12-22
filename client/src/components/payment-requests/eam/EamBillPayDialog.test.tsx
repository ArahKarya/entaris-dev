import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GaBill } from './eam-bills';

const ACCOUNTS = [
  { id: 'exp', accountNumber: '6.7', name: 'Pemeliharaan Kendaraan', accountType: 'EXPENSE' },
  { id: 'prepaid', accountNumber: '1.3.2', name: 'Biaya Dibayar Dimuka', accountType: 'ASSET' },
  { id: 'cash', accountNumber: '1.1.1', name: 'Kas Kecil', accountType: 'ASSET' },
  { id: 'unmapped', accountNumber: '1.1.9', name: 'Kas Lain', accountType: 'ASSET' },
];
const MAPPINGS = { CASH: [{ accountId: 'cash', accountNumber: '1.1.1', accountName: 'Kas Kecil' }] };

vi.mock('../../../lib/api', () => ({
  default: {
    get: vi.fn(async (url: string) => {
      if (url === '/coa/flat') return { data: ACCOUNTS };
      if (url === '/system-accounts') return { data: { mappings: MAPPINGS } };
      return { data: [] };
    }),
    post: vi.fn(),
  },
}));
// The picker's popover is not under test: list what it offers.
vi.mock('../../fixed-assets/AccountPicker', () => ({
  AccountPicker: ({ label, accounts }: { label: string; accounts: { accountNumber: string }[] }) => (
    <ul aria-label={label}>
      {accounts.map((a) => <li key={a.accountNumber}>{a.accountNumber}</li>)}
    </ul>
  ),
}));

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
    expect(offered(0)).toEqual(['6.7']);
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
    await waitFor(() => expect(offered(0)).toEqual(['6.7', '1.3.2']));
    expect(document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')!.disabled).toBe(false);
  });

  it('jenis lain juga hanya menawarkan akun kas yang dipetakan CASH, bukan awalan 1.1 (E2-R19)', async () => {
    renderDialog('MATERIAL_REQUEST');
    await waitFor(() => expect(offered(0)).toEqual(['6.7', '1.3.2']));
    await waitFor(() => expect(offered(1)).toEqual(['1.1.1']));
  });
});
