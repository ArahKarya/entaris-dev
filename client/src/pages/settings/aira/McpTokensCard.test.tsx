import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, patch } }));
vi.mock('@/lib/permissions', () => ({ can: () => true }));

import { McpTokensCard } from './McpTokensCard';
import { clientConfig, type McpTokenRow, kindChange, newTokenForm, tokenBody, type TokenKind } from './mcpTokenForm';

const OLD: McpTokenRow = {
  id: 't1', name: 'aira-lama', prefix: 'entmcp_abc', status: 'active', defaultActorUserId: 'u1', defaultActorName: 'Adi Admin', expiresAt: null, lastUsedAt: null, lastUsedIp: null,
  createdAt: '2026-01-05T00:00:00Z', rateLimitPerMin: 120, tokenKind: null, allUsers: true, allowPrivileged: true, allowedUserIds: [], allowedUsers: [], maxTier: null, allowedToolsets: [], listView: 'penuh', listToolsets: [], unlimited: true,
  actsAsSuperAdmin: true, unconfirmedSuperAdmins: [], createdByName: 'Adi Admin', waitingRequests: 0,
};
const PEOPLE = [
  { id: 'u1', fullName: 'Adi Admin', role: 'Admin', airaTier: 'direct', superAdmin: true, privileged: true },
  { id: 'u2', fullName: 'Budi Kasir', role: 'Accountant', airaTier: 'standard', superAdmin: false, privileged: false },
];
const WAIT = { timeout: 10_000 };

function show(rows: McpTokenRow[] = [OLD], canChooseSuperAdmin = true) {
  get.mockImplementation(async (url: string) => ({ data: url === '/ai/mcp/tokens' ? rows : { data: PEOPLE, canChooseSuperAdmin } }));
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><McpTokensCard /></QueryClientProvider>);
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const tick = (name: string | RegExp) => screen.findByRole('checkbox', { name }, WAIT);

Element.prototype.scrollIntoView ??= () => {}; // jsdom has none; the select needs it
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

  it('makes a schedule token without choosing people, and gives the account ID for the engine', async () => {
    const robot = { id: 'svc', fullName: 'AIRA Otomatis' };
    const row: McpTokenRow = {
      ...OLD, id: 't9', name: 'jadwal-lama', tokenKind: 'jadwal', defaultActorUserId: null, defaultActorName: null, allUsers: false, allowPrivileged: false,
      allowedUserIds: ['svc'], allowedUsers: [robot], maxTier: 'standard', unlimited: false, actsAsSuperAdmin: false,
    };
    show([row]);
    patch.mockResolvedValue({ data: {} });
    expect(await screen.findByRole('button', { name: /ID pengguna AIRA Otomatis/ }, WAIT)).toBeInTheDocument();
    press('Ubah');
    expect(await screen.findByText(/harus disetujui orang lain, bukan pembuat token ini/, {}, WAIT)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Budi Kasir' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: /Nama/ }), { target: { value: 'jadwal-baru' } });
    press('Simpan');
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/mcp/tokens/t9', { name: 'jadwal-baru' }), WAIT);
    // What the form sends for a new one: no people at all.
    expect(tokenBody({ ...newTokenForm(), name: 'x', kind: 'jadwal', maxTier: 'standard' })).not.toHaveProperty('allowedUserIds');
  });

  it('keeps the chosen level when the kind changes; Standard comes and goes with a schedule', () => {
    const change = (from: TokenKind, maxTier: string | null, to: TokenKind) => {
      const form = { ...newTokenForm(), kind: from, maxTier };
      return { ...form, ...kindChange(form, to) }.maxTier;
    };
    expect(change('banyak_orang', 'read', 'satu_orang')).toBe('read');
    expect(change('satu_orang', 'standard', 'banyak_orang')).toBe('standard');
    expect(change('banyak_orang', null, 'jadwal')).toBe('standard');
    expect(change('banyak_orang', 'read', 'jadwal')).toBe('read');
    expect(change('jadwal', 'read', 'satu_orang')).toBe('read');
    expect(change('jadwal', 'standard', 'satu_orang')).toBeNull();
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

  it('limiting shows a default actor who lost AIRA access, so they can be taken off', async () => {
    show([{ ...OLD, defaultActorUserId: 'u9', defaultActorName: 'Tono Lama' }]);
    patch.mockResolvedValue({ data: {} });
    await screen.findByText('Belum dibatasi', {}, WAIT);
    press('Batasi token ini');
    const tono = await tick('Tono Lama');
    expect(tono).toBeChecked();
    expect(screen.getByText('Tanpa Akses AIRA')).toBeInTheDocument();
    fireEvent.click(tono);
    press('Simpan');
    expect(await screen.findByText(/Pilih minimal satu orang/)).toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(await tick('Budi Kasir'));
    press('Simpan');
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/mcp/tokens/t1', { allUsers: false, allowPrivileged: false, allowedUserIds: ['u2'] }), WAIT);
  });

  it('revoking leaves the waiting requests alone unless the box is ticked, and is asked only when there are any', async () => {
    show([OLD, { ...OLD, id: 't2', name: 'aira-bocor', waitingRequests: 3 }]);
    post.mockResolvedValue({ data: {} });
    const revoke = async (index: number, ticked: boolean) => {
      fireEvent.click((await screen.findAllByRole('button', { name: 'Cabut' }, WAIT))[index]);
      const dialog = within(await screen.findByRole('alertdialog', {}, WAIT));
      const box = dialog.queryByRole('checkbox', { name: /Tolak juga 3 permintaan/ });
      expect(box !== null).toBe(index === 1);
      if (box) expect(box).not.toBeChecked();
      if (ticked) fireEvent.click(box!);
      fireEvent.click(dialog.getByRole('button', { name: 'Cabut token' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull(), WAIT);
    };
    await revoke(0, false);
    await revoke(1, true);
    await revoke(1, false);
    expect(post.mock.calls).toEqual([['/ai/mcp/tokens/t1/revoke', {}], ['/ai/mcp/tokens/t2/revoke', { rejectRequests: true }], ['/ai/mcp/tokens/t2/revoke', {}]]);
  });

  it('an expired token can be given a new date; a revoked one cannot be changed', async () => {
    const expired: McpTokenRow = { ...OLD, name: 'aira-habis', status: 'expired', expiresAt: '2026-01-31T16:59:59Z', tokenKind: 'banyak_orang', defaultActorUserId: null, defaultActorName: null, allUsers: false, allowPrivileged: false, allowedUserIds: ['u2'], allowedUsers: [{ id: 'u2', fullName: 'Budi Kasir' }], unlimited: false, actsAsSuperAdmin: false };
    show([expired, { ...expired, id: 't2', name: 'aira-cabut', status: 'revoked' }]);
    patch.mockResolvedValue({ data: {} });
    await screen.findByText('Kedaluwarsa', { selector: 'span,div' }, WAIT);
    expect(screen.getAllByRole('button', { name: 'Ubah' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Putar secret' })).toBeNull();
    press('Ubah');
    const day = await screen.findByLabelText(/Kedaluwarsa/, {}, WAIT);
    fireEvent.change(day, { target: { value: '31/12/2099' } });
    fireEvent.blur(day);
    press('Simpan');
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/mcp/tokens/t1', { expiresAt: new Date('2099-12-31T23:59:59').toISOString() }), WAIT);
  });

  it('a token held after a restore says why, can only be confirmed, checked or revoked, and is confirmed after a question', async () => {
    show([{ ...OLD, unlimited: false, allUsers: false, held: true, maxTier: 'read', allowedToolsets: ['penjualan'] }]);
    expect(await screen.findByText('Ditahan', {}, WAIT)).toBeInTheDocument();
    expect(screen.queryByText('Aktif')).toBeNull();
    expect(screen.getByText(/belum menyimpan batas token ini/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ubah' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Putar secret' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cabut' })).toBeInTheDocument();
    post.mockResolvedValue({ data: {} });
    press('Konfirmasi token');
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole('alertdialog', {}, WAIT)).getByRole('button', { name: 'Konfirmasi token' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/ai/mcp/tokens/t1/confirm-limits'), WAIT);
  });

  it('shows who made a token and marks one that acts as a super-admin', async () => {
    show([{ ...OLD, unlimited: false, maxTier: 'standard', createdByName: 'Siti Kelola' }]);
    expect(await screen.findByText('Bertindak sebagai super-admin', {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText('Siti Kelola')).toBeInTheDocument();
  });

  it('a super-admin confirms someone promoted after they were chosen by saving; others are told whom to ask', async () => {
    const row: McpTokenRow = { ...OLD, tokenKind: 'banyak_orang', defaultActorUserId: null, defaultActorName: null, allUsers: false, allowPrivileged: false, allowedUserIds: ['u1'], allowedUsers: [{ id: 'u1', fullName: 'Adi Admin' }], unlimited: false, actsAsSuperAdmin: false, unconfirmedSuperAdmins: ['Adi Admin'] };
    patch.mockResolvedValue({ data: {} });
    const { unmount } = show([row], false);
    expect(await screen.findByText('Perlu konfirmasi super-admin', {}, WAIT)).toBeInTheDocument();
    press('Ubah');
    expect(await screen.findByText(/Minta super-admin membuka token ini/, {}, WAIT)).toBeInTheDocument();
    press('Simpan');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), WAIT);
    expect(patch).not.toHaveBeenCalled();
    unmount();

    show([row]);
    await screen.findByText('Perlu konfirmasi super-admin', {}, WAIT);
    press('Ubah');
    expect(await screen.findByText(/Dengan menyimpan, Anda mengizinkan/, {}, WAIT)).toBeInTheDocument();
    press('Simpan');
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/mcp/tokens/t1', { allowedUserIds: ['u1'] }), WAIT);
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

  it('the tool list is chosen apart from the limits, and a view of toolsets needs at least one', async () => {
    show([{ ...OLD, listView: 'ringkas' }]);
    patch.mockResolvedValue({ data: {} });
    expect(await screen.findByText('Ringkas (cari dulu, lalu panggil)', {}, WAIT)).toBeInTheDocument();
    press('Ubah');
    fireEvent.click(await screen.findByRole('combobox', { name: 'Daftar tool' }, WAIT));
    fireEvent.click(await screen.findByRole('option', { name: 'Toolset pilihan' }, WAIT));
    press('Simpan');
    expect(await screen.findByText('Pilih minimal satu toolset untuk ditampilkan.')).toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('group', { name: 'Toolset yang ditampilkan' })).getByRole('checkbox', { name: 'penjualan' }));
    press('Simpan');
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/mcp/tokens/t1', { listView: 'toolset', listToolsets: ['penjualan'] }), WAIT);
  });

  it('the configuration asks for the compact list, except for a view of toolsets', () => {
    const headers = (view?: 'toolset') => JSON.parse(clientConfig('https://e.test', 'entmcp_x', view)).mcpServers.entaris.headers;
    expect(headers()).toEqual({ Authorization: 'Bearer entmcp_x', 'X-Entaris-Tools': 'compact' });
    expect(headers('toolset')).toEqual({ Authorization: 'Bearer entmcp_x' });
  });

  it.each([
    ['penuh', true],
    ['ringkas', false],
    ['toolset', false],
  ] as const)('a new token with the view %s: the dialog says its configuration asks for the compact list: %s', async (listView, told) => {
    show([]);
    post.mockResolvedValue({ data: { name: 'engine', token: 'entmcp_baru', signingSecret: 'entsig_x', listView } });
    await screen.findByText('Belum ada token', {}, WAIT);
    press('Buat token');
    fireEvent.change(await screen.findByRole('textbox', { name: /Nama/ }, WAIT), { target: { value: 'engine' } });
    fireEvent.click(await tick('Budi Kasir'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Buat token' }));
    await screen.findByRole('textbox', { name: 'Konfigurasi klien MCP' }, WAIT);
    expect(screen.queryAllByText(/Konfigurasi ini meminta daftar ringkas/)).toHaveLength(told ? 1 : 0);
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
