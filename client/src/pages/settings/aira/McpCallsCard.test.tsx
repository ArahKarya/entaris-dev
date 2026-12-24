import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, viewer } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), viewer: { mayDecide: true } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/components/approvals/decision-access', () => ({ decisionViewer: () => viewer }));

import { McpCallsCard } from './McpCallsCard';

const row = (id: string, decision: string) => ({
  id, tokenId: 't', tokenName: 'aira', actorUserId: 'u', actorName: 'Budi', channel: null, tool: `tool_${id}`, risk: 'critical', decision,
  httpStatus: null, durationMs: 5, approvalId: null, error: null, createdAt: '2026-10-01T03:00:00Z',
  docId: null, docNumber: null, amount: null, amountUnknown: false, mode: null,
  clientIp: null, rowCount: null,
});
const show = () => render(
  <MemoryRouter><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><McpCallsCard /></QueryClientProvider></MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  viewer.mayDecide = true;
  get.mockImplementation(async (url: string) => ({ data: url === '/ai/mcp/calls' ? { data: [row('a', 'uncertain'), row('b', 'allowed')], total: 2, page: 1, limit: 25 } : [] }));
  post.mockResolvedValue({ data: { ok: true } });
});

// The first render of the whole card is slow on a busy machine.
const WAIT = { timeout: 10_000 };

describe('McpCallsCard', { timeout: 20_000 }, () => {
  it('closes only an uncertain call, with the answer chosen', async () => {
    show();
    await screen.findAllByText('tool_a', {}, WAIT);
    const buttons = screen.getAllByRole('button', { name: 'Belum tercatat' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/ai/mcp/calls/a/resolve', { outcome: 'belum_tercatat' }), WAIT);
  });

  it('shows the document with a link, its value or that it is not known, and how it ran', async () => {
    const posted = { risk: 'critical', httpStatus: 201 };
    get.mockImplementation(async (url: string) => ({ data: url === '/ai/mcp/calls' ? { total: 2, page: 1, limit: 25, data: [
      { ...row('a', 'allowed'), ...posted, tool: 'pay_record', docId: 'p1', docNumber: 'PAY-1', amount: '1500000.00', mode: 'langsung' },
      { ...row('b', 'queued'), ...posted, tool: 'gr_create', docId: 'g1', docNumber: 'STT-1', amountUnknown: true, mode: 'persetujuan' },
    ] } : [] }));
    show();
    expect((await screen.findByRole('link', { name: 'PAY-1' }, WAIT)).getAttribute('href')).toBe('/payments?q=PAY-1');
    expect(screen.getByText('Rp 1.500.000')).toBeTruthy();
    expect(screen.getByText('nilai tidak diketahui')).toBeTruthy();
    expect([screen.getByText('langsung'), screen.getByText('lewat persetujuan')]).toHaveLength(2);
    expect(screen.getAllByText('Dijalankan')).toHaveLength(2); // an approved request no longer waits
  });

  it('shows where a call came from and how many rows a read handed over', async () => {
    get.mockImplementation(async (url: string) => ({ data: url === '/ai/mcp/calls' ? { total: 1, page: 1, limit: 25, data: [{ ...row('a', 'allowed'), risk: 'read', clientIp: '10.0.0.7', rowCount: 1200 }] } : [] }));
    show();
    expect(await screen.findByText('1.200 baris', {}, WAIT)).toBeTruthy();
    expect(screen.getByText('dari 10.0.0.7')).toBeTruthy();
  });

  it('filters on postings and downloads the filtered history as CSV', async () => {
    const create = vi.fn(() => 'blob:x');
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
    show();
    fireEvent.click(await screen.findByRole('switch', { name: 'Hanya posting' }, WAIT));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/ai/mcp/calls', { params: expect.objectContaining({ posted: 'true', page: 1 }) }), WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Unduh CSV' }));
    await waitFor(() => expect(create).toHaveBeenCalled(), WAIT);
    expect(get).toHaveBeenCalledWith('/ai/mcp/calls', { params: { posted: 'true', format: 'csv' }, responseType: 'blob' });
  });

  it('filters on what the daily summary tells about', async () => {
    show();
    fireEvent.click(await screen.findByRole('switch', { name: 'Isi ringkasan harian' }, WAIT));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/ai/mcp/calls', { params: expect.objectContaining({ summary: 'true', page: 1 }) }), WAIT);
  });

  it('shows no buttons to someone who may not decide approvals', async () => {
    viewer.mayDecide = false;
    show();
    await screen.findAllByText('tool_a', {}, WAIT);
    expect(screen.queryByRole('button', { name: 'Sudah tercatat' })).toBeNull();
  });
});
