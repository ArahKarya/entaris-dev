import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

import i18n from '@/i18n';
import { MessageItem } from './MessageItem';
import type { RunRequest, ViewMessage } from './types';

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

  it.each([
    ['expired', request({ expiresAt: '2026-01-05T00:00:00Z' }), {}, /^Kedaluwarsa/],
    ['a role without the approvals right', request(), { edit: false }, /tidak punya hak ubah Approval/],
    ['a value nobody knows', request({ amountState: 'tidak_diketahui' }), {}, /Baca isinya di Persetujuan/],
    ['Perlu Cek', request({ status: 'NeedsCheck' }), {}, /mungkin sudah tercatat/],
    ['running', request({ status: 'Executing' }), {}, 'Sedang dijalankan.'],
    ['rejected', request({ status: 'Rejected' }), {}, 'Ditolak, tidak dijalankan.'],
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
