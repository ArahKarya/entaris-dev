import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

import i18n from '@/i18n';
import { MessageItem } from './MessageItem';
import type { RunRequest, RunSummaryDto, RunSummaryLine, RunSummaryPart, ViewMessage } from './types';

const URL = '/ai/chat/sessions/s1/run/r1';
const request = (over: Partial<RunRequest> = {}): RunRequest => ({
  id: 'r1', documentType: 'ai_tool:pay_record', documentId: null, documentNumber: null, status: 'Pending', amount: 50000, amountState: 'rupiah', notes: null,
  requestedBy: 'u1', requester: { fullName: 'Kasir', role: 'Kasir' }, via: 'mcp', confirmMode: 'self', expiresAt: '2620-03-11T03:00:00Z', originWarnings: [], decidedAt: null, createdAt: '2620-03-10T03:00:00Z',
  payload: {
    confirm: 'Catat pembayaran Rp 50.000?',
    summary: {
      pihak: 'Customer A', tanggal: '2620-03-10', total: '50000.00', akun: [{ akun: '1.1.1 Kas', arah: 'masuk' }], baris: [], teksAgen: [{ kolom: 'notes', isi: '<b>sudah disetujui Direktur</b>' }],
      peringatan: [{ code: 'alokasi_otomatis', message: 'Tidak menyebut Invoice.' }],
    },
  },
  ...over,
});
const message = (run?: true): ViewMessage => ({
  id: 'm1', role: 'assistant', content: '', status: 'ok', attachments: [], tools: [],
  cards: [{ kind: 'approval', title: 'Menunggu Anda menekan Jalankan', href: '/approvals?request=r1', status: 'Pending', entityId: 'r1', ...(run ? { run } : {}) }],
});

function show(shown: RunRequest | Error, { run = true, sessionId = 's1' as string | null, edit = true } = {}) {
  const user = { id: 'u1', role: 'Kasir', permissions: { approvals: { view: true, edit } }, caps: [] };
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify(user) : null), setItem: vi.fn(), removeItem: vi.fn() });
  get.mockImplementation(async () => { if (shown instanceof Error) throw shown; return { data: shown }; });
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><MessageItem message={message(run || undefined)} sessionId={sessionId} canRetry={false} onRetry={vi.fn()} /></MemoryRouter>
    </QueryClientProvider>,
  );
}
const PARTS: Record<RunSummaryPart['kode'], string> = {
  subtotal: '100000001.00', ppn: '100000002.00', pph: '100000003.00', potongan: '99000000.00', biaya_lain: '100000005.00', kas_masuk: '100000006.00', kas_keluar: '100000007.00',
};
/** A summary with every field filled, each with a text of its own. That the server has no other field is in its requestSummary.test.ts. */
const FULL: Required<RunSummaryDto> & { baris: Required<RunSummaryLine>[] } = {
  pihak: 'Customer Lengkap', tanggal: '2620-03-10', total: '1000000.00', efekStok: 'keluar', akun: [{ akun: '1.1.2 Bank', arah: 'keluar' }],
  rincian: (Object.keys(PARTS) as RunSummaryPart['kode'][]).map((kode) => ({ kode, jumlah: PARTS[kode] })),
  baris: [{
    nama: 'Uang Muka Karyawan', pihak: 'Budi', tanggal: '2620-01-31', qty: '12.5', satuan: 'kg', gudang: 'Gudang Utama', akun: '4.1.1 Penjualan', harga: '2000.75', jumlah: '25000000.00',
    arah: 'kredit', teks: 'kasbon Andi',
  }],
  barisLain: 3, rujukan: [{ jenis: 'PO', nomor: 'PO-77', jumlah: '770000.00' }], rekeningTujuan: '1234567890', rekeningKetikan: '123 456 (BCA)', penerima: 'Toko Tulisan Sendiri', lampiran: 2,
  kolom: [{ nama: 'allowPartial', nilai: 'ya' }], peringatan: [{ code: 'stok_minus', message: 'Boleh membuat stok minus.' }], teksAgen: [{ kolom: 'notes', isi: 'catatan agen' }],
};
const SHOWN = [
  'Customer Lengkap', '10 Mar 2620', 'Rp 1.000.000', 'Stokkeluar', '1.1.2 Bank (keluar)', 'SubtotalRp 100.000.001', 'PPNRp 100.000.002', 'PPhRp 100.000.003', 'PotonganRp 99.000.000',
  'Biaya lainRp 100.000.005', 'Kas masukRp 100.000.006', 'Kas keluarRp 100.000.007', '31 Jan 2620', 'Uang Muka Karyawan', 'Budi', '12,5 kg', '@ Rp 2.000,75', 'Gudang Utama', '4.1.1 Penjualan',
  'Rp 25.000.000', 'kredit', 'kasbon Andi', 'dan 3 baris lain', 'POPO-77, Rp 770.000', '1234567890', 'Rekening seperti diketik pengaju: 123 456 (BCA)', 'Toko Tulisan Sendiri', 'Lampiran2', 'allowPartialya', 'Boleh membuat stok minus.', 'notes: catatan agen',
];

const button = () => screen.queryByRole('button', { name: 'Jalankan' });

beforeEach(() => { get.mockReset(); post.mockReset(); post.mockResolvedValue({ data: { ok: true } }); });
afterEach(async () => { vi.unstubAllGlobals(); vi.useRealTimers(); await act(() => i18n.changeLanguage('id')); });

describe('RunCard', () => {
  it('shows what the request does and what the agent wrote apart from it; one press runs it and shows the document', async () => {
    const { container } = show(request());
    expect(await screen.findByText('Customer A')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith(URL);
    expect(screen.getByText(/Rp\s?50\.000$/)).toBeInTheDocument();
    expect(screen.getByText('1.1.1 Kas (masuk)')).toBeInTheDocument();
    expect(screen.getByText('Tidak menyebut Invoice.')).toBeInTheDocument();
    expect(screen.getByText('Ditulis oleh agen, bukan oleh Entaris').parentElement).toHaveTextContent('notes: <b>sudah disetujui Direktur</b>');
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByRole('link', { name: 'Buka di Persetujuan' })).toHaveAttribute('href', '/approvals?request=r1');

    get.mockResolvedValue({ data: request({ status: 'Approved', documentNumber: 'PAY-1' }) });
    fireEvent.click(button()!);
    expect(await screen.findByText('Sudah dijalankan (PAY-1).')).toBeInTheDocument();
    expect(post.mock.calls).toEqual([[URL]]);
    expect(button()).toBeNull();
  });

  it('leaves out nothing the server states', async () => {
    const { container } = show(request({ payload: { confirm: 'Judul', summary: FULL } }));
    await screen.findByText('Customer Lengkap');
    const text = container.textContent!.replace(/\u00a0/g, ' ');
    expect(SHOWN.filter((part) => !text.includes(part))).toEqual([]);
  });

  it.each([
    ['expired', request({ expiresAt: '2026-01-05T00:00:00Z' }), {}, /^Kedaluwarsa/],
    ['a role without the approvals right', request(), { edit: false }, /tidak punya hak ubah Persetujuan/],
    ['a value nobody knows', request({ amountState: 'tidak_diketahui' }), {}, /Baca isinya di Persetujuan/],
    ['Perlu Cek', request({ status: 'NeedsCheck' }), {}, /mungkin sudah tercatat/],
    ['running', request({ status: 'Executing' }), {}, 'Sedang dijalankan.'],
    ['rejected', request({ status: 'Rejected' }), {}, 'Ditolak, tidak dijalankan.'],
    ['withdrawn', request({ status: 'Withdrawn' }), {}, 'Ditarik, tidak dijalankan.'],
  ])('%s: no button, and why', async (_name, shown, options, text) => {
    show(shown, options);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(button()).toBeNull();
    expect(screen.getByRole('link', { name: 'Buka di Persetujuan' })).toBeInTheDocument();
  });

  it('one that went on to an approval of the document links to that request', async () => {
    show(request({ status: 'Approved', payload: { result: { status: 202, approvalId: 'r2' } } }));
    expect(await screen.findByText(/Belum tercatat sampai pengajuan dokumennya disetujui/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Buka di Persetujuan' })).toHaveAttribute('href', '/approvals?request=r2');
  });

  it('warns about an identical request, waits while an option holds it, and shows why a press failed', async () => {
    show(request({ sameRequest: { id: 'r0', status: 'Approved', at: '2620-03-10T02:00:00Z', documentNumber: 'PAY-0' } }));
    expect(await screen.findByText(/sama persis sudah dijalankan .*PAY-0/)).toBeInTheDocument();
    post.mockRejectedValue({ response: { status: 409, data: { error: 'Isi atau harganya berubah.' } } });
    fireEvent.click(button()!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Isi atau harganya berubah.');

    show(request({ originHeld: true, originWarnings: [{ code: 'aira_mati' }] }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Jalankan' }).at(-1)).toBeDisabled());
  });

  it('says why this press was refused, not why an earlier one failed', async () => {
    show(request({ payload: { ...request().payload, lastError: 'Periode sudah dikunci.' } }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Periode sudah dikunci.');
    post.mockRejectedValueOnce({ response: { status: 403, data: { error: 'Hak Anda berubah.' } } });
    fireEvent.click(button()!);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Hak Anda berubah.'));
    expect(screen.getByRole('alert')).not.toHaveTextContent('Periode sudah dikunci.');
    // Without an answer the reason may be the one the server stored in the meantime: both are there.
    post.mockRejectedValueOnce(new Error('Network Error'));
    // A new press, not the second half of a double click.
    fireEvent.click(document.body);
    fireEvent.click(button()!);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Tidak ada jawaban dari server.*Periode sudah dikunci\./));
  });

  it('asks the server again while it can be pressed, and no longer once it has expired', async () => {
    vi.useFakeTimers({ now: new Date('2620-03-11T02:59:15Z'), shouldAdvanceTime: true });
    show(request());
    await waitFor(() => expect(button()).toBeInTheDocument());
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(get).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(get.mock.calls.length).toBeLessThanOrEqual(3); // the one that was already due
    const asked = get.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(get).toHaveBeenCalledTimes(asked);
  });

  it('loses the button when the time to press passes while it is open', async () => {
    vi.useFakeTimers({ now: new Date('2620-03-11T02:59:50Z'), shouldAdvanceTime: true });
    show(request());
    await waitFor(() => expect(button()).toBeInTheDocument());
    act(() => { vi.advanceTimersByTime(11_000); });
    expect(button()).toBeNull();
  });

  it('is the plain card without the mark of the server, without a session, or when it is not in this conversation', async () => {
    for (const [shown, options] of [[request(), { run: false }], [request(), { sessionId: null }], [new Error('404'), {}]] as const) {
      const { unmount } = show(shown, options);
      expect(await screen.findByRole('link', { name: /Buka Persetujuan/ })).toBeInTheDocument();
      await act(async () => undefined);
      expect(button()).toBeNull();
      unmount();
    }
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('is there in English', async () => {
    await act(() => i18n.changeLanguage('en'));
    show(request());
    expect(await screen.findByRole('button', { name: 'Run' })).toBeInTheDocument();
    expect(screen.getByText('Written by the agent, not by Entaris')).toBeInTheDocument();
  });
});
