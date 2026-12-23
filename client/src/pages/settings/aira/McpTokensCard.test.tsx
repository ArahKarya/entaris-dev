import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, patch } }));
vi.mock('@/lib/permissions', () => ({ can: () => true }));

import { McpTokensCard } from './McpTokensCard';
import type { McpTokenRow } from './mcpTokenForm';

const OLD: McpTokenRow = {
  id: 't1', name: 'aira-lama', prefix: 'entmcp_abc', status: 'active', defaultActorUserId: 'u1', defaultActorName: 'Adi Admin', expiresAt: null, lastUsedAt: null, lastUsedIp: null,
  createdAt: '2026-01-05T00:00:00Z', rateLimitPerMin: 120, tokenKind: null, allUsers: true, allowPrivileged: true, allowedUserIds: [], allowedUsers: [], maxTier: null, allowedToolsets: [], unlimited: true,
};
const PEOPLE = [
  { id: 'u1', fullName: 'Adi Admin', role: 'Admin', airaTier: 'direct', superAdmin: true, privileged: true },
  { id: 'u2', fullName: 'Budi Kasir', role: 'Accountant', airaTier: 'standard', superAdmin: false, privileged: false },
];
const WAIT = { timeout: 10_000 };

function show(rows: McpTokenRow[] = [OLD], canChooseSuperAdmin = true) {
  get.mockImplementation(async (url: string) => ({ data: url === '/ai/mcp/tokens' ? rows : { data: PEOPLE, canChooseSuperAdmin } }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><McpTokensCard /></QueryClientProvider>);
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const tick = (name: string | RegExp) => screen.findByRole('checkbox', { name }, WAIT);

beforeEach(() => vi.clearAllMocks());

describe('McpTokensCard', { timeout: 30_000 }, () => {
  it('creates a token only for the people chosen and shows a ready configuration once', async () => {
    show([]);
    post.mockResolvedValue({ data: { name: 'engine', token: 'entmcp_baru', signingSecret: 'entsig_x' } });
    await screen.findByText('Belum ada token', {}, WAIT);
    press('Buat token');
    fireEvent.change(await screen.findByRole('textbox', { name: /Nama/ }, WAIT), { target: { value: 'engine' } });
    const budi = await tick('Budi Kasir');
    const send = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Buat token' }));
    send();
    expect(await screen.findByText(/Pilih minimal satu orang/)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    // "All AIRA users" shows who is included: the Admin only with the extra tick.
    fireEvent.click(await tick('Semua pengguna AIRA'));
    expect(await tick('Adi Admin')).not.toBeChecked();
    expect(budi).toBeChecked();
    fireEvent.click(await tick(/Sertakan orang berhak tinggi/));
    expect(await tick('Adi Admin')).toBeChecked();
    fireEvent.click(await tick('Semua pengguna AIRA'));
    fireEvent.click(await tick('Budi Kasir'));
    send();
    await waitFor(() => expect(post).toHaveBeenCalled(), WAIT);
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('/ai/mcp/tokens');
    expect(body).toMatchObject({ name: 'engine', tokenKind: 'banyak_orang', allUsers: false, allowPrivileged: false, allowedUserIds: ['u2'], maxTier: null, allowedToolsets: [] });
    expect(body.expiresAt).toEqual(expect.any(String));
    const config = (await screen.findByRole('textbox', { name: 'Konfigurasi klien MCP' }, WAIT)) as HTMLTextAreaElement;
    expect(JSON.parse(config.value).mcpServers.entaris.headers.Authorization).toBe('Bearer entmcp_baru');
  });

  it('marks an old token, and limiting it starts from its default actor', async () => {
    show();
    patch.mockResolvedValue({ data: {} });
    expect(await screen.findByText('Belum dibatasi', {}, WAIT)).toBeInTheDocument();
    press('Batasi token ini');
    expect(await tick('Adi Admin')).toBeChecked();
    fireEvent.click(await tick('Budi Kasir'));
    press('Simpan');
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/mcp/tokens/t1', { allUsers: false, allowPrivileged: false, allowedUserIds: ['u1', 'u2'] }), WAIT);
  });

  it('renaming sends the name only', async () => {
    show([{ ...OLD, unlimited: false, allUsers: false, allowPrivileged: false, allowedUserIds: ['u1', 'u9'], allowedUsers: [{ id: 'u1', fullName: 'Adi Admin' }, { id: 'u9', fullName: 'Tono Lama' }] }], false);
    patch.mockResolvedValue({ data: {} });
    expect(await screen.findByText('Adi Admin, Tono Lama', {}, WAIT)).toBeInTheDocument();
    expect(screen.queryByText('Belum dibatasi')).toBeNull();
    press('Ubah');
    expect(await tick('Tono Lama')).toBeChecked();
    fireEvent.change(screen.getByRole('textbox', { name: /Nama/ }), { target: { value: 'aira-baru' } });
    press('Simpan');
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/mcp/tokens/t1', { name: 'aira-baru' }), WAIT);
  });

  it('someone who is not a super-admin cannot choose one', async () => {
    show([], false);
    await screen.findByText('Belum ada token', {}, WAIT);
    press('Buat token');
    expect(await tick('Adi Admin')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(await tick('Semua pengguna AIRA'));
    expect(await tick(/Sertakan orang berhak tinggi/)).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/Hanya super-admin yang dapat memilih/)).toBeInTheDocument();
  });
});
