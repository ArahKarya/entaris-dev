/** A vehicle without tax and insurance records is not "all in order" (14.109). */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import GaVehicleReportTab from './GaVehicleReportTab';

const costs = { service: 0, fuel: 0, tax: 0, insurance: 0, incident: 0 };
const report = (taxes: object[]) => ({
  period: { from: '2026-01-01', to: '2026-12-31', months: 12 },
  asset: { id: 'v1', code: 'V-1', name: 'Truk' },
  tco: { breakdown: costs, totalCost: 0, costPerMonth: 0, distanceKm: null, costPerKm: null, fuelCostPerKm: null, totalLiters: 0, kmPerLiter: null, counts: costs },
  monthlyTrend: [], compliance: { taxes, insurances: [], openIncidents: [], issueCount: 0 },
  condition: { lastInspection: null, activeTires: [], activeTireCount: 0, lastOil: null },
});
function show(taxes: object[]) {
  get.mockImplementation(async (url: string) => ({ data: url.includes('/report') ? report(taxes) : {} }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><GaVehicleReportTab assetId="v1" /></MemoryRouter></QueryClientProvider>,
  );
}

describe('GaVehicleReportTab', () => {
  it('says that there is no document data', async () => {
    show([]);
    expect(await screen.findByText('Belum ada data dokumen')).toBeInTheDocument();
    expect(screen.queryByText('Semua dokumen aman')).toBeNull();
  });
  it('says that all is in order when there is data', async () => {
    show([{ type: 'KIR', periodYear: 2026, dueDate: '2027-06-01', paidAt: null, amount: 1, state: 'OK', daysRemaining: 300 }]);
    expect(await screen.findByText('Semua dokumen aman')).toBeInTheDocument();
  });
});
