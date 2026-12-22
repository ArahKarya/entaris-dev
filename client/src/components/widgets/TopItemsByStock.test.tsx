import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import TopItemsByStock from './TopItemsByStock';
import { stockLevel } from './topItemsStockLevel';

const row = { code: 'X', unit: 'kg', averageCost: 1000, stockValue: 5000 };

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('TopItemsByStock', () => {
  it('marks an inactive item holding stock as inactive instead of giving it a reorder level', () => {
    expect(stockLevel(5, 100, false)).toEqual({ label: 'Inactive', variant: 'neutral' });
    expect(stockLevel(5, 100)).toEqual({ label: 'Critical', variant: 'danger' });
  });

  it('shows the inactive badge, not Critical, for an inactive row', async () => {
    get.mockResolvedValue({
      data: [
        { ...row, id: 'a', name: 'Active low', currentStock: 5, minimumStock: 100, isActive: true },
        { ...row, id: 'b', name: 'Retired', currentStock: 5, minimumStock: 100, isActive: false },
      ],
    });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <TopItemsByStock />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const retired = (await screen.findByText('Retired')).closest('tr')!;
    expect(retired.textContent).toContain('Inactive');
    expect(retired.textContent).not.toContain('Critical');
    expect(screen.getByText('Active low').closest('tr')!.textContent).toContain('Critical');
  });
});
