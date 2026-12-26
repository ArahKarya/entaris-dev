import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('@/contexts/CompanySettingsContext', () => ({ useCompanySettings: () => null }));

import { WarehouseStockDashboard } from './WarehouseStockDashboard';

const item = (code: string, name: string, category: string | null) => ({ itemId: code, code, name, unit: 'Kg', category, qty: 5, averageCost: 10, value: 50 });
const snapshot = {
  asOfDate: '2026-12-01', valuationNote: '', grandTotalValue: 150, unassignedValue: 0,
  warehouses: [{ warehouseId: 'w1', code: 'G', name: 'Gudang', location: null, isDefault: true, totalValue: 150, itemCount: 3, items: [item('TPG', 'Tepung', 'Barang Dagang'), item('BLT', 'Baut', 'Suku Cadang'), item('X', 'Lain', null)] }],
};

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(async () => {
  await i18n.changeLanguage('en');
  get.mockImplementation(async (url: string) => ({ data: url.includes('stock-snapshot') ? snapshot : { data: [] } }));
});

function open(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}><WarehouseStockDashboard /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('WarehouseStockDashboard categories (88)', () => {
  it('shows the category of each item in the language of the user', async () => {
    open('/warehouse-stock');
    const row = (await screen.findByText('Tepung')).closest('tr')!;
    expect(within(row).getAllByText(/Trading goods/).length).toBeGreaterThan(0);
    expect(within(screen.getByText('Baut').closest('tr')!).getAllByText(/Suku Cadang/).length).toBeGreaterThan(0);
    expect(within(screen.getByText('Lain').closest('tr')!).getAllByText(/Other/).length).toBeGreaterThan(0);
  });

  it('filters on it', async () => {
    open('/warehouse-stock?category=Barang+Dagang');
    expect(await screen.findByText('Tepung')).toBeInTheDocument();
    expect(screen.queryByText('Baut')).not.toBeInTheDocument();
  });
});
