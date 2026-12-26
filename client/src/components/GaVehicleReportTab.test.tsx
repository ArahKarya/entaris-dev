/** A vehicle without active tax and insurance is not "all in order" (14.109); an incomplete inspection says so (14.70). */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import GaVehicleReportTab from './GaVehicleReportTab';

const costs = { service: 0, fuel: 0, tax: 0, insurance: 0, incident: 0 };
const report = (taxes: object[], lastInspection: object | null) => ({
  period: { from: '2026-01-01', to: '2026-12-31', months: 12 },
  asset: { id: 'v1', code: 'V-1', name: 'Truk' },
  tco: { breakdown: costs, totalCost: 0, costPerMonth: 0, distanceKm: null, costPerKm: null, fuelCostPerKm: null, totalLiters: 0, kmPerLiter: null, counts: costs },
  monthlyTrend: [], compliance: { taxes, insurances: [], openIncidents: [], issueCount: 0 },
  condition: { lastInspection, activeTires: [], activeTireCount: 0, lastOil: null },
});
function show(taxes: object[], lastInspection: object | null = null) {
  get.mockImplementation(async (url: string) => ({ data: url.includes('/report') ? report(taxes, lastInspection) : {} }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><GaVehicleReportTab assetId="v1" /></MemoryRouter></QueryClientProvider>,
  );
}

describe('GaVehicleReportTab', () => {
  // The server sends active documents only: a paid tax is not in the list but is on record.
  it('says that no document is active, not that there is no data', async () => {
    show([]);
    expect(await screen.findAllByText('Belum ada dokumen aktif')).toHaveLength(2);
    expect(screen.queryByText('Belum ada data dokumen')).toBeNull();
    expect(screen.queryByText('Semua dokumen aman')).toBeNull();
  });
  it('says that all is in order when there is data', async () => {
    show([{ type: 'KIR', periodYear: 2026, dueDate: '2027-06-01', paidAt: null, amount: 1, state: 'OK', daysRemaining: 300 }]);
    expect(await screen.findByText('Semua dokumen aman')).toBeInTheDocument();
  });
  it.each([[33, '5/33 diperiksa'], [null, '5 titik diperiksa']])('shows the checked points next to the last result (total %s)', async (totalPoints, text) => {
    show([], { tanggal: '2026-07-03', overallResult: 'BAIK', odometer: null, notes: null, checkedPoints: 5, totalPoints });
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});
