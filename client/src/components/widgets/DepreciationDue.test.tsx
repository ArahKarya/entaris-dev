// The depreciation widget (50): overdue months are named, and the month's figure says what it counts.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import DepreciationDue from './DepreciationDue';

const entry = (id: string, dueDate: string) => ({ id, assetNumber: `FA-${id}`, assetName: 'Mesin', category: 'Mesin', amount: 200_000, dueDate });

function renderWidget(depreciationDue: object) {
  get.mockResolvedValue({ data: { depreciationDue } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={client}><DepreciationDue /></QueryClientProvider></MemoryRouter>);
}

beforeEach(() => get.mockReset());

describe('DepreciationDue', () => {
  it('lists an overdue month first and says how many there are', async () => {
    renderWidget({
      thisMonthAmount: 6_964_583, thisMonthEntries: 6, upcoming: [entry('4', '2026-12-01')],
      overdue: { count: 1, amount: 200_000, entries: [entry('4b', '2026-11-01')] },
    });
    expect(await screen.findByText(/1 jadwal dari bulan-bulan sebelumnya belum diposting/)).toBeInTheDocument();
    expect(screen.getAllByText('Terlambat')).toHaveLength(1);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('FA-4b'), expect.stringContaining('FA-4')]);
    expect(screen.getByText('Beban bulan ini (sudah dan belum diposting)')).toBeInTheDocument();
  });

  it('says everything is posted when nothing is left', async () => {
    renderWidget({ thisMonthAmount: 0, thisMonthEntries: 0, upcoming: [] });
    expect(await screen.findByText('Semua jadwal sudah diposting')).toBeInTheDocument();
  });
});
