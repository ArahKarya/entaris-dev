import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get, post } }));
vi.mock('sonner', () => ({ toast: { warning: vi.fn(), success: vi.fn() } }));

import { toast } from 'sonner';
import JournalEntryModal from './JournalEntryModal';

const coa = [
  { id: 'a1', accountNumber: '1.1.1', name: 'Petty Cash', isGroup: false },
  { id: 'a2', accountNumber: '1.1.3', name: 'Bank Mandiri', isGroup: false },
  { id: 'a3', accountNumber: '6.20', name: 'Beban Sewa Kendaraan', isGroup: false },
  { id: 'g1', accountNumber: '6', name: 'Beban', isGroup: true, children: [{ id: 'a4', accountNumber: '6.40', name: 'Beban Marketing', isGroup: false }] },
];

beforeAll(() => {
  // jsdom lacks these; cmdk and Radix popper use them.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockImplementation(async (url: string) => ({
    data: url === '/coa/flat' ? ['a1', 'a2', 'a3', 'a4'].map((id) => ({ id, partyRole: null })) : coa,
  }));
});

function renderModal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <JournalEntryModal isOpen onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe('JournalEntryModal: pemilih akun dengan pencarian', () => {
  it('mengetik di kolom cari menyaring akun, tanpa scroll manual', async () => {
    renderModal();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/coa'));
    const [firstPicker] = await screen.findAllByRole('combobox');
    fireEvent.click(firstPicker);

    const search = await screen.findByRole('combobox', { name: /cari|search/i }).catch(() => null);
    const input = search ?? (await screen.findAllByRole('combobox')).find((el) => el.tagName === 'INPUT')!;
    fireEvent.change(input, { target: { value: 'mandiri' } });

    await waitFor(() => {
      expect(screen.getByText('1.1.3 - Bank Mandiri')).toBeTruthy();
      expect(screen.queryByText('1.1.1 - Petty Cash')).toBeNull();
    });
  });

  it('mencari lewat nomor akun, dan akun anak dari grup ikut muncul', async () => {
    renderModal();
    const [firstPicker] = await screen.findAllByRole('combobox');
    fireEvent.click(firstPicker);
    const input = (await screen.findAllByRole('combobox')).find((el) => el.tagName === 'INPUT')!;

    fireEvent.change(input, { target: { value: '6.40' } });
    await waitFor(() => expect(screen.getByText('6.40 - Beban Marketing')).toBeTruthy());
    // akun grup (isGroup) tidak boleh bisa dipilih
    expect(screen.queryByText('6 - Beban')).toBeNull();
  });

  it('memilih akun mengisi baris dan tampil di pemicu', async () => {
    renderModal();
    const [firstPicker] = await screen.findAllByRole('combobox');
    fireEvent.click(firstPicker);
    const input = (await screen.findAllByRole('combobox')).find((el) => el.tagName === 'INPUT')!;
    fireEvent.change(input, { target: { value: 'sewa' } });
    fireEvent.click(await screen.findByText('6.20 - Beban Sewa Kendaraan'));

    await waitFor(() => {
      const trigger = screen.getAllByRole('combobox')[0];
      expect(within(trigger).getByText('6.20 - Beban Sewa Kendaraan')).toBeTruthy();
    });
  });

  it('menampilkan peringatan dari jurnal yang tersimpan', async () => {
    const warning = 'Akun 1.7.3 Akumulasi Penyusutan Mesin harus sama dengan register Aset Tetap';
    post.mockResolvedValue({ data: { id: 'j1', entryNumber: 'JV-1', warnings: [warning] } });
    renderModal();
    fireEvent.change(await screen.findByPlaceholderText('Keterangan transaksi'), { target: { value: 'Koreksi susut' } });
    fireEvent.change(screen.getByLabelText('Debit baris 1'), { target: { value: '1000' } });
    fireEvent.change(screen.getByLabelText('Kredit baris 2'), { target: { value: '1000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Posting ke Buku Besar' }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(warning, { id: warning }));
    expect(toast.success).toHaveBeenCalledWith('Jurnal JV-1 diposting.');
  });
});

describe('JournalEntryModal: cents (19)', () => {
  const fill = async (debit: string, credit: string) => {
    renderModal();
    fireEvent.change(await screen.findByPlaceholderText('Keterangan transaksi'), { target: { value: 'Uji sen' } });
    fireEvent.change(screen.getByLabelText('Debit baris 1'), { target: { value: debit } });
    fireEvent.change(screen.getByLabelText('Kredit baris 2'), { target: { value: credit } });
  };
  const status = () => screen.getByRole('status').textContent!.replace(/\u00a0/g, ' ');
  const postButton = () => screen.getByRole('button', { name: 'Posting ke Buku Besar' });

  it('shows the cents of the totals and of the difference', async () => {
    await fill('1.000,40', '1.000');
    expect(status()).toContain('Rp 0,40');
    expect(screen.getByText(/^Rp.1\.000,40$/)).toBeInTheDocument();
    expect(screen.getByText(/^Rp.1\.000$/)).toBeInTheDocument();
    expect(postButton()).toBeDisabled();
  });

  it('one cent apart is not balanced', async () => {
    await fill('100,10', '100,09');
    expect(status()).toContain('Rp 0,01');
    expect(postButton()).toBeDisabled();
  });

  it('equal sums with cents are balanced', async () => {
    await fill('0,30', '0,10');
    fireEvent.change(screen.getByLabelText('Kredit baris 1'), { target: { value: '0,20' } });
    expect(status()).toContain('Seimbang');
    expect(postButton()).toBeEnabled();
  });
});

describe('JournalEntryModal: accounts and status before posting (100)', () => {
  const option = async (search: string, label: string) => {
    fireEvent.click((await screen.findAllByRole('combobox'))[0]);
    fireEvent.change((await screen.findAllByRole('combobox')).find((el) => el.tagName === 'INPUT')!, { target: { value: search } });
    return (await screen.findByText(label)).closest('[role="option"]')!;
  };

  it('marks a control account and an account that needs a party, and does not let them be chosen', async () => {
    get.mockImplementation(async (url: string) => ({
      data: url === '/coa/flat' ? [{ id: 'a2', partyRole: 'AR' }, { id: 'a3', partyRole: null }] : coa,
    }));
    renderModal();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/coa/flat', { params: { rule: 'manual_journal' } }));
    const control = await option('petty', '1.1.1 - Petty Cash');
    await waitFor(() => expect(control).toHaveAttribute('aria-disabled', 'true'));
    expect(control).toHaveTextContent('akun kontrol');
    fireEvent.change(screen.getAllByRole('combobox').find((el) => el.tagName === 'INPUT')!, { target: { value: 'mandiri' } });
    const party = (await screen.findByText('1.1.3 - Bank Mandiri')).closest('[role="option"]')!;
    expect(party).toHaveAttribute('aria-disabled', 'true');
    expect(party).toHaveTextContent('perlu Customer/Supplier');
  });

  it('an empty form is neither balanced nor off by Rp 0', async () => {
    renderModal();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Isi debit dan kredit');
    expect(status).not.toHaveTextContent('Selisih');
  });

  it('writes the refusal without the right code and with a readable date', async () => {
    post.mockRejectedValue({ response: { data: { error: 'Periode s.d. 2026-01-31 sudah dikunci. Butuh hak Jurnal ke akun kontrol (journal.control).' } } });
    renderModal();
    fireEvent.change(await screen.findByPlaceholderText('Keterangan transaksi'), { target: { value: 'Uji' } });
    fireEvent.change(screen.getByLabelText('Debit baris 1'), { target: { value: '1000' } });
    fireEvent.change(screen.getByLabelText('Kredit baris 2'), { target: { value: '1000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Posting ke Buku Besar' }));
    expect(await screen.findByText('Periode s.d. 31 Jan 2026 sudah dikunci. Butuh hak Jurnal ke akun kontrol.')).toBeInTheDocument();
  });
});

it('leaves inactive accounts out and names a missing right as a possible reason (100)', async () => {
  get.mockImplementation(async (url: string) => ({
    data: url === '/coa/flat' ? [{ id: 'a3', partyRole: null }]
      : [...coa, { id: 'a9', accountNumber: '6.99', name: 'Beban Sewa Lama', isGroup: false, isActive: false }],
  }));
  renderModal();
  fireEvent.click((await screen.findAllByRole('combobox'))[0]);
  const search = (await screen.findAllByRole('combobox')).find((el) => el.tagName === 'INPUT')!;
  fireEvent.change(search, { target: { value: 'sewa' } });
  expect(await screen.findByText('6.20 - Beban Sewa Kendaraan')).toBeInTheDocument();
  expect(screen.queryByText('6.99 - Beban Sewa Lama')).toBeNull();
  fireEvent.change(search, { target: { value: 'petty' } });
  const control = (await screen.findByText('1.1.1 - Petty Cash')).closest('[role="option"]')!;
  await waitFor(() => expect(control).toHaveTextContent('akun kontrol/pajak, lewat modulnya atau butuh hak khusus'));
});

describe('JournalEntryModal: control accounts (rule 40)', () => {
  const years = [
    { id: 'y1', name: '2025', isClosed: true, lastReopenDay: '2026-04-30' },
    { id: 'y2', name: '2099', isClosed: true, lastReopenDay: '2100-04-30' },
    { id: 'y3', name: '2024', isClosed: false, lastReopenDay: '2025-04-30' },
  ];
  const setup = async (kind: string | null) => {
    get.mockImplementation(async (url: string) => {
      if (url === '/journals/control-accounts') return { data: { data: kind ? [{ accountId: 'a3', kind }] : [] } };
      if (url === '/fiscal-years') return { data: years };
      return { data: url === '/coa/flat' ? ['a1', 'a2', 'a3', 'a4'].map((id) => ({ id, partyRole: null })) : coa };
    });
    post.mockResolvedValue({ data: {} });
    renderModal();
    fireEvent.change(await screen.findByPlaceholderText('Keterangan transaksi'), { target: { value: 'Koreksi' } });
    fireEvent.click((await screen.findAllByRole('combobox'))[0]);
    fireEvent.click((await screen.findByText('6.20 - Beban Sewa Kendaraan')).closest('[role="option"]')!);
    fireEvent.change(screen.getByLabelText('Debit baris 1'), { target: { value: '1000' } });
    fireEvent.change(screen.getByLabelText('Kredit baris 2'), { target: { value: '1000' } });
  };
  const postButton = () => screen.getByRole('button', { name: 'Posting ke Buku Besar' });
  const reason = (value: string) => fireEvent.change(screen.getByLabelText(/^Alasan/), { target: { value } });

  it('asks for a reason and sends it', async () => {
    await setup('AR');
    expect(await screen.findByText('Jurnal ke akun kontrol')).toBeInTheDocument();
    expect(screen.queryByText('Koreksi tahun')).toBeNull();
    expect(postButton()).toBeDisabled();
    reason('pendek');
    expect(postButton()).toBeDisabled();
    reason('Penyesuaian hasil opname');
    fireEvent.click(postButton());
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ controlReason: 'Penyesuaian hasil opname' });
    expect(post.mock.calls[0]![1]).not.toHaveProperty('originFiscalYearId');
  });

  it('Retained Earnings also asks which closed year is corrected, past its last day to reopen', async () => {
    await setup('RETAINED_EARNINGS');
    await screen.findByText('Jurnal ke akun kontrol');
    reason('Tagihan 2025 baru datang');
    expect(postButton()).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/^Koreksi tahun/));
    const option = await screen.findByRole('option', { name: '2025' });
    expect(screen.queryByRole('option', { name: '2099' })).toBeNull();
    expect(screen.queryByRole('option', { name: '2024' })).toBeNull();
    fireEvent.click(option);
    fireEvent.click(postButton());
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]![1]).toMatchObject({ controlReason: 'Tagihan 2025 baru datang', originFiscalYearId: 'y1' });
  });

  it('asks nothing for other accounts', async () => {
    await setup(null);
    expect(postButton()).toBeEnabled();
    expect(screen.queryByText('Jurnal ke akun kontrol')).toBeNull();
  });
});
