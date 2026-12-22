import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import ProductionCostSummary from './ProductionCostSummary';

const metrics = {
  inputKg: 10_000, inputRp: 61_200_000, materialRp: 60_000_000, packagingRp: 1_200_000, mainKg: 6_500, mainRp: 64_200_000,
  byproductKg: 0, byproductRp: 0, conversionCostRp: 3_000_000, yieldPct: 65, inputPerKg: 6_000,
  rawMaterialPerKg: 9_230.77, packagingPerKg: 184.62, glPerKg: 9_876.92,
};
const noMain = {
  inputKg: 1_000, inputRp: 3_000_000, materialRp: 3_000_000, packagingRp: 0, mainKg: 0, mainRp: 0,
  byproductKg: 600, byproductRp: 2_400_000, conversionCostRp: 0, yieldPct: null, inputPerKg: 3_000,
  rawMaterialPerKg: null, packagingPerKg: null, glPerKg: null,
};

/** The E6-R12 acceptance run and a menir run without a main output, as the server sends them. */
const REPORT = {
  period: { start: '2421-03-01', end: '2421-03-31' },
  summary: [
    { outputName: 'Beras', warehouseName: 'Gudang A', withoutMainOutput: false, runCount: 1, ...metrics },
    { outputName: 'Tanpa hasil utama', warehouseName: 'Gudang A', withoutMainOutput: true, runCount: 1, ...noMain },
  ],
  total: { outputName: 'TOTAL', warehouseName: '', withoutMainOutput: false, runCount: 2, ...metrics, inputKg: 11_000, materialRp: 63_000_000, yieldPct: 59.09, rawMaterialPerKg: 9_692.31 },
  runs: [
    { runId: 'r2', runNumber: 'PR-2', date: '2421-03-06', outputName: 'Tanpa hasil utama', warehouseName: 'Gudang A', withoutMainOutput: true, byproductNames: ['Menir'], ...noMain },
  ],
  meta: { basis: 'posted', runsWithoutMainOutput: 1 },
};

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset();
  get.mockImplementation(async (url: string) => (url.startsWith('/reports/') ? { data: REPORT } : { data: [] }));
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ProductionCostSummary />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ProductionCostSummary (E6-R12)', () => {
  it('shows material and packaging per kg, and the run without a main output on its own row with no per-kg figures', async () => {
    await i18n.changeLanguage('id');
    renderPage();
    expect(await screen.findByRole('columnheader', { name: 'Nilai Bahan Keluar/kg' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Kemasan/kg' })).toBeInTheDocument();

    const beras = screen.getByRole('button', { name: /Beras, Gudang A/ }).closest('tr')!;
    expect(beras).toHaveTextContent('9.230,77');
    expect(beras).toHaveTextContent('184,62');
    expect(beras).toHaveTextContent('65,00%');

    const toggle = screen.getByRole('button', { name: /Tanpa hasil utama, Gudang A/ });
    const row = toggle.closest('tr')!;
    expect(within(row).getAllByText('—').length).toBeGreaterThanOrEqual(3);
    fireEvent.click(toggle);
    expect(await screen.findByText('PR-2')).toBeInTheDocument();
    expect(screen.getByText('Menir')).toBeInTheDocument();
  });
});
