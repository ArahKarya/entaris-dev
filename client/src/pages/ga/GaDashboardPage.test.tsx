/** Links of the asset summary open the data they count (14.90). */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('../../lib/api', () => ({ default: { get } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: () => true, getStoredUser: () => null }));

import { GaDashboardPage } from './GaDashboardPage';

describe('GaDashboardPage', () => {
  it('opens fixed assets and the clicked work order', async () => {
    get.mockImplementation(async (url: string) => {
      if (url.includes('by-category')) return { data: [{ category: 'Mesin', count: 1, total_cost: 10, total_book_value: 10 }] };
      if (url.includes('work-orders')) return { data: [{ id: 'wo-9', code: 'WO-9', title: 'Ganti roll', status: 'OPEN', priority: 'HIGH', dueAt: null, asset: null }] };
      return { data: [] };
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><GaDashboardPage /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('link', { name: /Ganti roll/ }, { timeout: 10_000 })).toHaveAttribute('href', '/ga/maintenance?wo=wo-9');
    const all = screen.getAllByRole('link', { name: /Lihat semua/ }).map((a) => a.getAttribute('href'));
    expect(all).toEqual(['/fixed-assets', '/ga/maintenance']);
  });
});
