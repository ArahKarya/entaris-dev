// The cost account picker of a standard (47): GET /coa is a tree, the picker needs every active detail account.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('@/lib/permissions', async (original) => ({ ...(await original<object>()), can: () => true, cap: () => true }));

import ProductionCostStandardsTab from './ProductionCostStandardsTab';

const child = { id: 'a-1', accountNumber: '5.12', name: 'Biaya Konversi', isGroup: false, isActive: true };
const group = { id: 'g-5', accountNumber: '5', name: 'Beban Pokok', isGroup: true, isActive: true };
const standard = (account: { id: string; accountNumber: string; name: string }) => ({
  id: 's-1', name: 'Listrik', description: null, costSide: 'InputSide', basis: 'InputQty', defaultRate: '300', isActive: true,
  costAccountId: account.id, costAccount: account, itemId: null, item: null, warehouseId: null, warehouse: null,
});

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => get.mockReset());

async function openEdit(account: { id: string; accountNumber: string; name: string }) {
  get.mockImplementation(async (url: string) => ({
    data: url === '/coa' ? [{ ...group, children: [child] }]
      : url === '/coa/flat' ? [group, child]
      : url === '/inventory/production-cost-standards' ? { data: [standard(account)] }
      : [],
  }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><MemoryRouter><ProductionCostStandardsTab /></MemoryRouter></QueryClientProvider>);
  const menu = (await screen.findAllByRole('button', { name: /listrik/i }))[0];
  fireEvent.keyDown(menu, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: /edit|ubah/i }));
  return screen.findByRole('dialog');
}

it('names an account that sits under a group', async () => {
  const dialog = await openEdit(child);
  await waitFor(() => expect(dialog).toHaveTextContent('5.12 · Biaya Konversi'));
});

it('still names the stored account after it was deactivated', async () => {
  const dialog = await openEdit({ id: 'a-old', accountNumber: '6.99', name: 'Beban Lama' });
  await waitFor(() => expect(dialog).toHaveTextContent('6.99 · Beban Lama'));
});
