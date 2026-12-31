import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn() },
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('@/lib/api', () => ({ default: api }));
vi.mock('sonner', () => ({ toast }));

import { InventoryItemsTab } from './InventoryItemsTab';

const item = { id: 'i1', code: 'GKP', name: 'Gabah', unit: 'Kg', category: null, description: null, currentStock: '0', averageCost: '0', minimumStock: '0', isActive: true };

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(async () => {
  await i18n.changeLanguage('id');
  vi.clearAllMocks();
  api.put.mockResolvedValue({ data: {} });
});

/** Item lists the forms keep under their own query keys. */
const PICKER_KEYS = [['inventory-items-active'], ['inventory-items-active', 'w1'], ['inventory-items-po'], ['inventory-items-gr']];

async function openMenu(over: Partial<typeof item> = {}, canEdit = true) {
  api.get.mockImplementation(async (url: string) => ({ data: url === '/inventory/items' ? { data: [{ ...item, ...over }], total: 1, page: 1, limit: 25 } : { data: [] } }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const key of PICKER_KEYS) qc.setQueryData(key, []);
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <InventoryItemsTab canEdit={canEdit} onCreate={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} onShowMovements={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.pointerDown(await screen.findByRole('button', { name: 'Aksi untuk GKP' }, { timeout: 5000 }), { button: 0, ctrlKey: false });
  await screen.findByRole('menuitem', { name: 'Riwayat mutasi' });
  return qc;
}
const choose = (name: string) => fireEvent.click(screen.getByRole('menuitem', { name }));
const confirm = async () => fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Ya, nonaktifkan' }));

describe('InventoryItemsTab: deactivate an item (64)', () => {
  it('asks first, then sends only the active flag', async () => {
    await openMenu();
    choose('Nonaktifkan item');
    expect(api.put).not.toHaveBeenCalled();
    await confirm();
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/inventory/items/i1', { isActive: false }));
    expect(toast.success).toHaveBeenCalledWith('Gabah dinonaktifkan.');
  });

  it('shows why the server refuses', async () => {
    api.put.mockRejectedValue({ response: { data: { error: 'Item tidak dapat dinonaktifkan selama masih memiliki stok.' } } });
    await openMenu();
    choose('Nonaktifkan item');
    await confirm();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Item tidak dapat dinonaktifkan selama masih memiliki stok.'));
  });

  it('an inactive item can be used again', async () => {
    await openMenu({ isActive: false });
    expect(screen.queryByRole('menuitem', { name: 'Nonaktifkan item' })).not.toBeInTheDocument();
    choose('Aktifkan item');
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/inventory/items/i1', { isActive: true }));
  });

  it.each([[true, 'Nonaktifkan item'], [false, 'Aktifkan item']])('the item lists of the forms are read again (active before: %s)', async (isActive, action) => {
    const qc = await openMenu({ isActive });
    choose(action);
    if (isActive) await confirm();
    await waitFor(() => expect(PICKER_KEYS.map((key) => qc.getQueryState(key)?.isInvalidated)).toEqual(PICKER_KEYS.map(() => true)));
  });

  it('is not offered without the right to edit', async () => {
    await openMenu({}, false);
    expect(screen.queryByRole('menuitem', { name: /onaktifkan item/ })).not.toBeInTheDocument();
  });
});

describe('InventoryItemsTab: VAT status of many items', () => {
  const two = [item, { ...item, id: 'i2', code: 'BRS', name: 'Beras' }];
  const open = (url: string, canEdit = true) => {
    api.get.mockImplementation(async (path: string) => ({ data: path === '/inventory/items' ? { data: two, total: 2, page: 1, limit: 25 } : { data: [] } }));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[url]}>
          <InventoryItemsTab canEdit={canEdit} onCreate={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} onShowMovements={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('lists items without a status and sets it on the ticked ones', async () => {
    api.put.mockResolvedValue({ data: { updated: 1 } });
    open('/?vatStatus=empty');
    fireEvent.click(await screen.findByRole('button', { name: 'Isi status PPN' }));
    expect(api.get).toHaveBeenCalledWith('/inventory/items', { params: expect.objectContaining({ vatStatus: 'empty' }) });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Beras/ }));
    expect(within(dialog).getByRole('button', { name: 'Isi 1 item' })).toBeDisabled();
    fireEvent.keyDown(within(dialog).getByRole('combobox', { name: /Status PPN/ }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'Kena PPN' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Isi 1 item' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/inventory/items/vat-status', { ids: ['i1'], vatStatus: 'TAXABLE' }));
    expect(toast.success).toHaveBeenCalledWith('Status PPN 1 item disimpan.');
  });

  it('is offered only with that filter, to someone who may edit', async () => {
    open('/');
    await screen.findAllByText('Beras');
    expect(screen.queryByRole('button', { name: 'Isi status PPN' })).not.toBeInTheDocument();
    cleanup();
    open('/?vatStatus=empty', false);
    await screen.findAllByText('Beras');
    expect(screen.queryByRole('button', { name: 'Isi status PPN' })).not.toBeInTheDocument();
  });
});
