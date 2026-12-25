import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { McpMonitorCard } from './McpMonitorCard';

const calm = {
  registry: { loaded: 538, skipped: [] as string[] }, pending: { count: 0, oldest: null }, needsCheck: 0, uncertain: 0,
  pdfAvailable: true, expiringTokens: [], surge: { today: 2, average: 1.5, high: false },
  events: { state: 'mati', waiting: 0, failed: 0 },
};
const show = () => render(
  <MemoryRouter><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><McpMonitorCard /></QueryClientProvider></MemoryRouter>,
);
const WAIT = { timeout: 10_000 };

beforeEach(() => { get.mockReset(); });

describe('McpMonitorCard', { timeout: 20_000 }, () => {
  it('a calm day: figures without advice', async () => {
    get.mockResolvedValue({ data: calm });
    show();
    expect(await screen.findByText('538 tool', {}, WAIT)).toBeTruthy();
    expect(screen.getByText('Biasanya 1,5 per hari.')).toBeTruthy();
    expect(screen.getByText('Tersedia')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says what is wrong and where to go', async () => {
    get.mockResolvedValue({ data: {
      registry: { loaded: 537, skipped: ['je_create'] }, pending: { count: 3, oldest: { id: 'r1', createdAt: '2026-10-01T03:00:00Z' } }, needsCheck: 1, uncertain: 2,
      pdfAvailable: false, expiringTokens: [{ id: 't', name: 'aira-dev', expiresAt: '2026-10-05T03:00:00Z' }], surge: { today: 40, average: 4, high: true }, events: { state: 'aktif', waiting: 4, failed: 2 },
    } });
    show();
    expect((await screen.findByRole('link', { name: /^Tertua:/ }, WAIT)).getAttribute('href')).toBe('/approvals?request=r1');
    expect(screen.getByRole('link', { name: 'Buka Persetujuan' })).toBeTruthy();
    for (const text of [/1 tool dilewati.*je_create/, /Lebih dari 3 kali biasanya \(4 per hari\)/, /^aira-dev sampai /, /build:pdf/, /^4 menunggu dikirim, 2 gagal/]) expect(screen.getByText(text)).toBeTruthy();
  });

  it('an unreadable list and a history too young to compare', async () => {
    get.mockResolvedValue({ data: { ...calm, registry: { loaded: 0, skipped: [] }, surge: { today: 30, average: null, high: false } } });
    show();
    expect(await screen.findByText('Tidak terbaca', {}, WAIT)).toBeTruthy();
    expect(screen.getByText('Riwayat belum cukup untuk dibandingkan.')).toBeTruthy();
  });

  it.each([
    ['mati', 'Tidak dipakai', null],
    ['tanpa_rahasia', 'Tidak dikirim', /AIRA_ENGINE_TURN_SECRET kosong/],
    ['alamat_salah', 'Tidak dikirim', /AIRA_EVENTS_URL salah/],
  ])('events to the engine that are not sent: %s', async (state, value, why) => {
    get.mockResolvedValue({ data: { ...calm, events: { state, waiting: 0, failed: 0 } } });
    show();
    expect(await screen.findByText(value, {}, WAIT)).toBeTruthy();
    if (why) expect(screen.getByText(why)).toBeTruthy();
  });
});
