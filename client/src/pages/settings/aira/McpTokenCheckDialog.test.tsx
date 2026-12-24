import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));

import { McpTokenCheckDialog, type TokenCheck } from './McpTokenCheckDialog';
import type { McpTokenRow } from './mcpTokenForm';

const ROW = { id: 't1', name: 'aira-dev', defaultActorUserId: null, defaultActorName: null, allowedUsers: [{ id: 'u2', fullName: 'Budi Kasir' }] } as unknown as McpTokenRow;
const GOOD: TokenCheck = {
  refusal: null, token: { status: 'active', expiresAt: '2099-01-01T00:00:00Z', daysLeft: 180 }, serviceEnabled: true, mustSign: true, secretReadable: true,
  person: { refusal: null, fullName: 'Budi Kasir' }, level: { own: 'direct', token: 'standard', effective: 'standard' },
  tools: { total: 100, read: 60, direct: 10, approval: 30 }, linkBase: 'https://erp.contoh.id', engine: { configured: true, online: true, latencyMs: 12 },
};
const WAIT = { timeout: 10_000 };

async function test(result: TokenCheck) {
  post.mockResolvedValue({ data: result });
  render(<QueryClientProvider client={new QueryClient()}><McpTokenCheckDialog row={ROW} onClose={vi.fn()} /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Uji' }, WAIT));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/ai/mcp/tokens/t1/check', { userId: 'u2' }), WAIT);
}

beforeEach(() => {
  vi.clearAllMocks();
  get.mockResolvedValue({ data: { data: [] } });
});

describe('McpTokenCheckDialog', { timeout: 30_000 }, () => {
  it('tests for the person on the token, and says it does not test the token in the engine', async () => {
    await test(GOOD);
    expect(await screen.findByText('Panggilan atas nama Budi Kasir dilayani.', {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText('Standar (level orangnya Langsung, dibatasi token)')).toBeInTheDocument();
    expect(screen.getByText('100 tool: 60 baca, 10 langsung, 30 menunggu persetujuan')).toBeInTheDocument();
    expect(screen.getAllByText('Baik')).toHaveLength(8);
    expect(screen.getByText(/Uji ini tidak memeriksa token atau signing secret yang terpasang di engine AIRA/)).toBeInTheDocument();
  });

  it('gives the answer of the call and every reason next to it', async () => {
    const refusal = { status: 403, code: 'actor_privileged' };
    await test({ ...GOOD, refusal, person: { ...GOOD.person, refusal }, level: null, tools: null, linkBase: null, token: { ...GOOD.token, daysLeft: 3 }, engine: { configured: true, online: false, latencyMs: null } });
    expect(await screen.findByText('Panggilan atas nama Budi Kasir ditolak: 403 actor_privileged.', {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText(/Berhak tinggi. Centang/)).toBeInTheDocument();
    expect(screen.getAllByText('Gagal')).toHaveLength(1);
    expect(screen.getAllByText('Perhatikan')).toHaveLength(3);
  });
});
