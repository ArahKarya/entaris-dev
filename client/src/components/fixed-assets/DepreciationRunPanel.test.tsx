// The monthly run (101): a month that has not started cannot be posted, as in the asset detail.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { post } }));

import { DepreciationRunPanel } from './DepreciationRunPanel';

function renderPanel(month: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><DepreciationRunPanel month={month} onMonthChange={vi.fn()} /></QueryClientProvider>);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2097-10-10T03:00:00Z'));
  post.mockReset().mockResolvedValue({
    data: { posted: 0, dryRun: true, totalAmount: 1_250_000, items: [{ assetNumber: 'FA-1', name: 'Mesin', category: 'Mesin', amount: 1_250_000, periodDate: '2097-10-01' }] },
  });
});
afterEach(() => vi.useRealTimers());

describe('DepreciationRunPanel', () => {
  it('does not post a later month and says why', async () => {
    renderPanel('2097-12');
    expect(await screen.findByRole('button', { name: /^posting 1/i })).toBeDisabled();
    expect(screen.getByText(/^Belum waktunya/)).toBeInTheDocument();
    expect(screen.getByLabelText('Bulan periode')).toHaveAttribute('max', '2097-10');
  });

  it('posts the current month, and prints the total once in full', async () => {
    renderPanel('2097-10');
    await waitFor(() => expect(screen.getByRole('button', { name: /^posting 1/i })).toBeEnabled());
    expect(screen.queryByText(/^Belum waktunya/)).toBeNull();
    const cards = screen.getByRole('region', { name: /ringkasan pratinjau/i });
    expect(cards.textContent!.match(/1\.250\.000/g)).toHaveLength(1);
  });
});
