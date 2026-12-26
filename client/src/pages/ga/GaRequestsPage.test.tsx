/** An approved service request says which work order it became and leads to it (14.111). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';

const { get, patch, success } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, patch } }));
vi.mock('sonner', () => ({ toast: { success, error: vi.fn() } }));

import { RequestsTab } from './GaRequestsPage';

const Where = () => <output>{useLocation().pathname + useLocation().search}</output>;
const request = (over: object) => ({
  id: 's1', status: 'SUBMITTED', jenisService: 'OLI', deskripsi: 'Ganti oli', odometer: null, urgensi: 'HIGH', rejectedReason: null,
  createdAt: '2026-07-01T00:00:00.000Z', approvedAt: null, asset: { id: 'v1', code: 'KDR-1', name: 'Truk' }, ...over,
});

async function choose(action: RegExp, list: object[]) {
  get.mockImplementation(async (url: string) => ({ data: url.includes('service') ? list : [] }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><RequestsTab canEdit onCreate={() => {}} /><Where /></MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.keyDown(await screen.findByRole('button', { name: /^Aksi/ }, { timeout: 10_000 }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}

// jsdom does not implement what the select and the menu use.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn(() => false);

describe('RequestsTab', { timeout: 20_000 }, () => {
  beforeEach(() => vi.clearAllMocks());

  it('names the new work order after the approval, with a button that opens it', async () => {
    patch.mockResolvedValue({ data: { id: 's1', status: 'APPROVED', workOrderId: 'wo-1', workOrderCode: 'WO-2026-0007' } });
    await choose(/^Setujui/, [request({})]);
    await waitFor(() => expect(success).toHaveBeenCalled());
    const [text, options] = success.mock.calls[0];
    expect(text).toBe('Pengajuan disetujui. Work order WO-2026-0007 dibuat.');
    options.action.onClick();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('/ga/maintenance?wo=wo-1'));
  });

  it('opens the work order from the row of an approved request', async () => {
    await choose(/Buka work order WO-7/, [request({ status: 'APPROVED', workOrder: { id: 'wo-7', code: 'WO-7', status: 'OPEN' } })]);
    expect(screen.getByRole('status')).toHaveTextContent('/ga/maintenance?wo=wo-7');
  });
});
