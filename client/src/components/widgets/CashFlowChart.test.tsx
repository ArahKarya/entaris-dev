import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import CashFlowChart from './CashFlowChart';

// E2-R20 (PR-9.K2): the dashboard cash widget reads GET /dashboard/cash-flow (cash account journals)
// for the selected period and says where its figures come from.

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ data: { startDate: '2413-06-01', endDate: '2413-06-30', days: [], totalIn: 477_500_000, totalOut: 42_000_000, net: 435_500_000 } });
});

describe('CashFlowChart widget', () => {
  it('shows cash in, out and net of the period from the ledger', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <CashFlowChart startDate="2413-06-01" endDate="2413-06-30" />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/477\.500\.000|477,500,000/)).toBeTruthy();
    expect(screen.getByText(/42\.000\.000|42,000,000/)).toBeTruthy();
    expect(screen.getByText(/435\.500\.000|435,500,000/)).toBeTruthy();
    expect(screen.getByText(/(jurnal akun kas|cash and bank account journals)/)).toBeTruthy();
    expect(get).toHaveBeenCalledWith('/dashboard/cash-flow', { params: { startDate: '2413-06-01', endDate: '2413-06-30' } });
  });
});
