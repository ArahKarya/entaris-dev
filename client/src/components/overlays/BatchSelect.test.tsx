import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { BatchSelect } from './BatchSelect';

const batch = { id: 'b1', movementNumber: 'SM-1', date: '2026-12-01', qtyInbound: 1500, unitCost: 2200, qtyConsumed: 0, qtyAvailable: 1500, sourceType: 'x', sourceRef: null, sourceRefId: null };

describe('BatchSelect (80)', () => {
  beforeEach(() => void get.mockResolvedValue({ data: { data: [batch], item: { id: 'i1', unit: 'Pcs' } } }));

  it.each([
    ['id', '1 batch, total 1.500 Pcs tersedia', '1.500 Pcs tersedia (Rp 2.200 per Pcs)'],
    ['en', '1 batch, 1,500 Pcs available in total', '1,500 Pcs available (Rp 2,200 per Pcs)'],
  ])('counts in the unit of the item, in plain words (%s)', async (language, summary, option) => {
    await i18n.changeLanguage(language);
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <BatchSelect itemId="i1" warehouseId="w1" value="b1" onChange={vi.fn()} label="Batch" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(summary)).toBeInTheDocument();
    expect(container).toHaveTextContent(option);
    expect(container.textContent).not.toMatch(/Kg|FIFO|WAC|legacy/);
  });
});
