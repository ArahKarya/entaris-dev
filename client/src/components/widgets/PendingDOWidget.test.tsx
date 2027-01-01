import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import PendingDOWidget from './PendingDOWidget';

const show = (rows: object[]) => {
  get.mockResolvedValue({ data: rows });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><PendingDOWidget /></MemoryRouter>
    </QueryClientProvider>,
  );
};

describe('PendingDOWidget', () => {
  it('shows the quantity that is left to bill', async () => {
    await i18n.changeLanguage('id');
    show([{ id: 'a', doNumber: 'SJ-1', date: '2026-11-20', customer: { id: 'c', name: 'CV Maju' }, itemCount: 1, totalQty: 40, unit: 'karung', ageDays: 3 }]);
    expect(await screen.findByText(/Sisa 40 karung/)).toBeInTheDocument();
    expect(screen.getByText('Surat Jalan Belum Ditagih')).toBeInTheDocument();
  });

  it('says that everything is billed', async () => {
    await i18n.changeLanguage('en');
    show([]);
    expect(await screen.findByText('All Delivery Orders are invoiced')).toBeInTheDocument();
  });
});
