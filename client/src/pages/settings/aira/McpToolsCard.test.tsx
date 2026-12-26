import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, patch, rights } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), rights: { edit: true } }));
vi.mock('@/lib/api', () => ({ default: { get, patch } }));
vi.mock('@/lib/permissions', () => ({ can: () => rights.edit, cap: () => true }));

import { McpToolsCard, type ToolRow } from './McpToolsCard';

const tool = (over: Partial<ToolRow>): ToolRow => ({
  name: 'coa_create', desc: 'Buat akun', toolset: 'akuntansi', risk: 'write', toolClass: 'uang', enabled: true, setting: null, runsForAll: false, documentApproval: false, locks: [], ...over,
});
const WAIT = { timeout: 10_000 };
let answer: { data: ToolRow[]; total: number; guardsReadable: boolean };

function show(...rows: ToolRow[]) {
  answer = { data: rows, total: 530, guardsReadable: true };
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><McpToolsCard /></QueryClientProvider>);
}
const lastParams = () => get.mock.calls.at(-1)?.[1].params;
/** Opens a select by keyboard and picks an option. */
async function pick(label: string, option: string) {
  fireEvent.keyDown(await screen.findByRole('combobox', { name: label }, WAIT), { key: 'Enter' });
  fireEvent.keyDown(await screen.findByRole('option', { name: option }, WAIT), { key: 'Enter' });
}

// Not in jsdom; the select needs them.
beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); Element.prototype.hasPointerCapture = vi.fn(() => false); });
beforeEach(() => {
  vi.clearAllMocks();
  rights.edit = true;
  get.mockImplementation(async () => ({ data: { ...answer, page: 1, limit: 25 } }));
  patch.mockResolvedValue({ data: {} });
});

describe('McpToolsCard', { timeout: 30_000 }, () => {
  it('asks for one page, and search and filters go to the server from page 1', async () => {
    show(tool({}));
    await screen.findByText('coa_create', {}, WAIT);
    expect(lastParams()).toEqual({ page: 1, limit: 25 });
    // Every filter names itself first, also where the text is cut off (105).
    for (const name of ['Toolset', 'Risiko', 'Kelas', 'Status']) expect(screen.getByRole('combobox', { name })).toHaveTextContent(new RegExp(`^${name}: semua$`));
    fireEvent.click(screen.getByRole('button', { name: 'Halaman berikutnya' }));
    await waitFor(() => expect(lastParams()).toEqual({ page: 2, limit: 25 }), WAIT);
    await pick('Status', 'Langsung untuk semua');
    await waitFor(() => expect(lastParams()).toEqual({ page: 1, limit: 25, status: 'auto' }), WAIT);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' akun ' } });
    await waitFor(() => expect(lastParams()).toEqual({ page: 1, limit: 25, status: 'auto', search: 'akun' }), WAIT);
  });

  it('sends only the field that changed, and asks before a tool runs at once for everybody', async () => {
    show(tool({ enabled: false }));
    fireEvent.click(await screen.findByRole('switch', { name: 'coa_create aktif' }, WAIT));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/ai/config/tools/coa_create', { enabled: true }), WAIT);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Persetujuan untuk coa_create' })).toBeEnabled(), WAIT);
    await pick('Persetujuan untuk coa_create', 'Selalu perlu persetujuan');
    await waitFor(() => expect(patch).toHaveBeenLastCalledWith('/ai/config/tools/coa_create', { tier: 'must_approve' }), WAIT);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Persetujuan untuk coa_create' })).toBeEnabled(), WAIT);
    await pick('Persetujuan untuk coa_create', 'Langsung untuk semua');
    const dialog = await screen.findByRole('alertdialog', {}, WAIT);
    expect(patch).toHaveBeenCalledTimes(2);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Langsung untuk semua' }));
    await waitFor(() => expect(patch).toHaveBeenLastCalledWith('/ai/config/tools/coa_create', { tier: 'auto' }), WAIT);
  });

  it('marks a tool that runs at once for everybody and names the guard that locks one', async () => {
    show(
      tool({ name: 'party_update', setting: 'auto', runsForAll: true }),
      tool({ name: 'fy_close', risk: 'critical', toolClass: 'kendali', locks: [{ option: 'kendali_oleh_orang', scope: 'tool' }, { option: 'kunci_auto', scope: 'auto' }] }),
      tool({ name: 'coa_list', risk: 'read', toolClass: null }),
    );
    expect(await screen.findAllByText('Langsung untuk semua, juga Standar dan grup', {}, WAIT)).toHaveLength(1);
    expect(screen.getByText('Pengaman "Tutup buku, kunci periode, dan kendali pembukuan hanya di layar" menyala: agen tidak bisa memakai tool ini.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Persetujuan untuk coa_list' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Persetujuan untuk fy_close' }), { key: 'Enter' });
    expect(await screen.findByRole('option', { name: 'Langsung untuk semua' }, WAIT)).toHaveAttribute('aria-disabled', 'true');
  });

  it('says that the approval of the document is the one a tool set to always needs', async () => {
    show(tool({ name: 'pi_create', setting: 'must_approve', documentApproval: true }), tool({ name: 'sret_create', documentApproval: true }), tool({ setting: 'must_approve' }));
    expect(await screen.findAllByText(/persetujuan dokumennya sudah cukup/, {}, WAIT)).toHaveLength(1);
  });

  it('someone who may not change settings only reads', async () => {
    rights.edit = false;
    show(tool({}));
    expect(await screen.findByRole('switch', { name: 'coa_create aktif' }, WAIT)).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('combobox', { name: 'Persetujuan untuk coa_create' })).toBeDisabled();
  });
});
