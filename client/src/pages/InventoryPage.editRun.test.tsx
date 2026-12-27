/** Editing a run from its row menu: the list row has no costs, machines, processes or downtime (44). */
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, put, toast, row } = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  row: { id: 'run1', runNumber: 'PR-202612-0007', date: '2026-12-21T00:00:00.000Z', notes: 'lama' },
}));
vi.mock('@/lib/api', () => ({ default: { get, put, post: vi.fn() } }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/hooks/useSettled', () => ({ useSettled: () => true }));
vi.mock('@/components/inventory/ProductionRunsTab', () => ({
  ProductionRunsTab: ({ onEdit }: { onEdit: (run: unknown) => void }) => <button type="button" onClick={() => onEdit(row)}>Ubah proses produksi</button>,
}));

import { stubRadixDom } from '@/components/fixed-assets/testing';
import { signInAs } from '@/test/asUser';
import { InventoryPage } from './InventoryPage';

vi.setConfig({ testTimeout: 60_000 });

const line = (id: string, itemId: string, lineType: string, quantity: string) => ({ id, itemId, lineType, quantity, isByProduct: false, unitPrice: null, warehouseId: 'w1', sourceMovementId: null });
const stored = {
  ...row,
  items: [line('l1', 'i1', 'Input', '100'), line('l2', 'i2', 'Output', '60')],
  runCosts: [{ standardId: null, description: 'Listrik', costSide: 'InputSide', basis: 'Fixed', rate: '5000', costAccountId: 'a1' }],
  runProcesses: [{ processId: 'p1' }, { processId: 'p2' }],
  runMachines: [{ machineId: 'm1', startAt: '2026-12-21T01:00:00.000Z', endAt: '2026-12-21T09:00:00.000Z' }],
  downtimes: [{ machineId: 'm1', category: 'Lain', durationMin: '15', reason: 'listrik' }],
};
const items = [
  { id: 'i1', name: 'GKP', code: 'GKP', unit: 'Kg', currentStock: 1000, averageCost: 100, type: 'RAW', isActive: true },
  { id: 'i2', name: 'Beras', code: 'BRS', unit: 'Kg', currentStock: 0, averageCost: 0, type: 'FINISHED', isActive: true },
];

let detail: () => Promise<unknown>;
beforeAll(stubRadixDom);
beforeEach(() => {
  signInAs({ edit: ['production', 'inventory'] });
  put.mockReset().mockResolvedValue({ data: { pendingApproval: true } });
  toast.error.mockReset();
  detail = () => Promise.resolve({ data: stored });
  get.mockReset().mockImplementation((url: string) => {
    if (url === '/inventory/production-runs/run1') return detail();
    if (url.startsWith('/approvals/pending')) return Promise.resolve({ data: { pending: false } });
    if (/\/inventory\/items/.test(url)) return Promise.resolve({ data: { data: items, items, total: 2 } });
    if (/warehouses/.test(url)) return Promise.resolve({ data: [{ id: 'w1', code: 'GD', name: 'Utama', isActive: true }] });
    if (/machines/.test(url)) return Promise.resolve({ data: [{ id: 'm1', code: 'M1', name: 'Mesin', isActive: true, idealRatePerHour: 10 }] });
    if (/processes/.test(url)) return Promise.resolve({ data: ['p1', 'p2'].map((id) => ({ id, name: id, isActive: true })) });
    return Promise.resolve({ data: [] });
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/inventory?tab=production&view=data']}><InventoryPage /></MemoryRouter>
    </QueryClientProvider>,
  );
});

it('sends the stored costs, machines, processes and downtime back when only the note changes', async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Ubah proses produksi' }));
  fireEvent.change(await screen.findByDisplayValue('lama'), { target: { value: 'baru' } });
  fireEvent.click(screen.getByRole('button', { name: /^(simpan|ajukan)/i }));
  await waitFor(() => expect(put).toHaveBeenCalled());
  const [url, sent] = put.mock.calls[0];
  expect(url).toBe('/inventory/production-runs/run1');
  expect(sent).toMatchObject({
    notes: 'baru',
    costs: [{ description: 'Listrik', costSide: 'InputSide', basis: 'Fixed', rate: 5000, costAccountId: 'a1' }],
    processIds: ['p1', 'p2'],
    runMachines: [{ machineId: 'm1', startAt: '2026-12-21T01:00:00.000Z', endAt: '2026-12-21T09:00:00.000Z' }],
    downtimes: [{ machineId: 'm1', category: 'Lain', durationMin: 15, reason: 'listrik' }],
  });
});

it('does not open the form when the run cannot be read', async () => {
  detail = () => Promise.reject({ response: { status: 500, data: {} } });
  fireEvent.click(await screen.findByRole('button', { name: 'Ubah proses produksi' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Data gagal dimuat.'));
  expect(screen.queryByRole('dialog')).toBeNull();
});
