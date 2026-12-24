// "Perlu perhatian" counts the requests its reader can do something about. One that waits for its
// requester's own press on Jalankan (PR-13.C2a) counts for that person only, and not once expired.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import AttentionList from './AttentionList';

const own = (requestedBy: string, expiresAt: string) => ({ requestedBy, documentType: 'ai_tool:pay_record', confirmMode: 'self', expiresAt });
const [LATER, PAST] = ['2605-03-11T03:00:00Z', '2026-01-05T00:00:00Z'];
const invoice = { requestedBy: 'staf', documentType: 'PurchaseInvoice', confirmMode: null, expiresAt: null };

function show(requests: object[]) {
  get.mockImplementation(async (url: string) => ({ data: url === '/approvals/requests' ? requests : [] }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><AttentionList canFinance={false} canApprovals /></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'boss', role: 'Admin', isSuperAdmin: true }) : null), setItem: vi.fn(), removeItem: vi.fn() });
});

describe('AttentionList: waiting requests', () => {
  it('leaves out what only somebody else can run, and what can no longer be run', async () => {
    show([own('staf', PAST), own('boss', PAST), own('staf', LATER), invoice]);
    expect(await screen.findByText('1 pengajuan menunggu persetujuan')).toBeInTheDocument();
  });

  it('counts one that waits for the reader themselves', async () => {
    show([own('boss', LATER), invoice]);
    expect(await screen.findByText('2 pengajuan menunggu persetujuan')).toBeInTheDocument();
  });

  it('shows no row when nothing is left', async () => {
    show([own('staf', PAST)]);
    expect(await screen.findByText(/Tidak ada|Semua/)).toBeInTheDocument();
    expect(screen.queryByText(/pengajuan menunggu/)).not.toBeInTheDocument();
  });
});
