/** Deleting the record the odometer came from tells the old and new value, or that it stays (14.71). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, del, success, warning } = vi.hoisted(() => ({ get: vi.fn(), del: vi.fn(), success: vi.fn(), warning: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, delete: del } }));
vi.mock('sonner', () => ({ toast: { success, error: vi.fn(), warning } }));

import { FuelSection } from './FuelSection';

beforeEach(() => {
  [get, del, success, warning].forEach((fn) => fn.mockReset());
  get.mockResolvedValue({ data: [{ id: 'f1', tanggal: '2026-07-01', odometer: 482000, liters: '10', totalCost: '100000' }] });
});

async function deleteLog(vehicleOdometer: object | null) {
  del.mockResolvedValue({ data: { vehicleOdometer } });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><FuelSection assetId="v1" canEdit canApprove={false} /></MemoryRouter></QueryClientProvider>);
  fireEvent.keyDown(await screen.findByRole('button', { name: /Aksi untuk log BBM/ }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Hapus' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Ya, Hapus' }));
  await waitFor(() => expect(success).toHaveBeenCalled());
}

describe('odometer after a delete', { timeout: 20_000 }, () => {
  it.each([
    ['lowered', { before: 482000, after: 48000 }, /482\.000 km ke 48\.000 km.*Data Kendaraan/],
    ['kept', { before: 482000, after: 482000 }, /tetap 482\.000 km.*Data Kendaraan/],
  ])('%s: says so', async (_name, change, text) => {
    await deleteLog(change);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(text), expect.anything());
  });
  it('says nothing when the record did not set the odometer', async () => {
    await deleteLog(null);
    expect(warning).not.toHaveBeenCalled();
  });
});
