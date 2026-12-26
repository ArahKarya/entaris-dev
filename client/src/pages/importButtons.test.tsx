import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ComponentType } from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn(() => Promise.resolve({ data: { data: [], items: [], entries: [], total: 0 } })) }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn() } }));

import COAPage from './COAPage';
import FixedAssetsPage from './FixedAssetsPage';
import { GeneralLedger } from './GeneralLedger';
import { InventoryPage } from './InventoryPage';
import { PartiesPage } from './PartiesPage';
import { stubRadixDom } from '@/components/fixed-assets/testing';
import { signInAs } from '@/test/asUser';

const pages: [string, ComponentType, RegExp][] = [
  ['Buku Besar', GeneralLedger, /buat jurnal|jurnal baru|jurnal manual|tambah/i],
  ['Customer & Supplier', PartiesPage, /tambah|baru/i],
  ['Bagan Akun', COAPage, /tambah|baru/i],
  ['Inventori', InventoryPage, /tambah|baru/i],
  ['Aset Tetap', FixedAssetsPage, /tambah|baru|daftar/i],
];

function open(Page: ComponentType) {
  get.mockImplementation((...args: unknown[]) => Promise.resolve({
    data: /coa|warehouses|summary|fiscal|settings/.test(String(args[0])) ? [] : { data: [], items: [], entries: [], total: 0 },
  } as never));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/?tab=items']}><Page /></MemoryRouter>
    </QueryClientProvider>,
  );
}

vi.setConfig({ testTimeout: 60_000 });
beforeAll(stubRadixDom);
afterEach(() => { vi.unstubAllGlobals(); });

describe('the import button (30)', () => {
  it.each(pages)('%s: a role with the edit right may add but not import', async (_name, Page, add) => {
    signInAs({ edit: ['parties', 'coa', 'journal', 'inventory', 'fixed_assets', 'settings'], caps: ['doc.cancel', 'journal.control'] });
    open(Page);
    expect((await screen.findAllByRole('button', { name: add })).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /^impor/i })).toBeNull();
  });
  it.each(pages)('%s: a super-admin sees it', async (_name, Page) => {
    signInAs({ superAdmin: true });
    open(Page);
    expect(await screen.findByRole('button', { name: /^impor/i })).toBeInTheDocument();
  });
});
