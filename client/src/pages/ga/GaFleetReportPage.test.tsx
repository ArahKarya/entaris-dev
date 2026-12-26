/** The fleet report knows active documents only, so it may not say that there is no data (14.109). */
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { GaFleetReportPage } from './GaFleetReportPage';

const costs = { service: 0, fuel: 0, tax: 0, insurance: 0, incident: 0, workorder: 0 };
const vehicle = {
  assetId: 'v1', code: 'V-1', name: 'Truk', noPlat: null, brand: null, tipe: null, categoryName: null, status: 'ACTIVE', condition: 'GOOD',
  odometerTerakhir: null, breakdown: costs, totalCost: 0, costPerMonth: 0, totalLiters: 0, taxState: 'NONE', taxDueDate: null,
  insuranceState: 'NONE', insuranceEndDate: null, openIncidentCount: 0, workOrderCount: 0, openWorkOrderCount: 0, materialRequestCount: 0, issueCount: 0,
};

it('a vehicle with only a paid tax has no active document', async () => {
  get.mockResolvedValue({ data: {
    period: { from: '2026-01-01', to: '2026-12-31', months: 12 }, vehicles: [vehicle], totals: { ...costs, totalCost: 0, vehicleCount: 1, costPerVehicle: 0 },
    distribution: [], topSpenders: [], monthlyTrend: [], compliance: { taxIssues: 0, insuranceIssues: 0, openIncidents: 0, vehiclesWithIssues: 0 },
  } });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><GaFleetReportPage /></MemoryRouter></QueryClientProvider>);
  expect(await screen.findByText('Belum ada dokumen aktif')).toBeInTheDocument();
  expect(screen.queryByText('Belum ada data dokumen')).toBeNull();
});
