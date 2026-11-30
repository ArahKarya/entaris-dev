import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn() } }));

import ApprovalPanel, { type ApprovalRequest } from './ApprovalPanel';

// The inbox lists every type, but only some can be reopened from it: a NeedsRevision request of
// another type must not show a resubmit button that does nothing.

const request = (id: string, documentType: string): ApprovalRequest => ({
  id,
  documentType,
  documentId: null,
  documentNumber: null,
  status: 'NeedsRevision',
  amount: 1000,
  payload: {},
  notes: 'perbaiki qty',
  requestedBy: 'u1',
  requester: { fullName: 'Staf Gudang', role: 'Accountant' },
  decidedAt: null,
  createdAt: '2026-11-20T01:00:00.000Z',
});

beforeEach(() => {
  // The panel reads the current user id from localStorage, which this test environment does not provide.
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'u1' }) : null), setItem: vi.fn(), removeItem: vi.fn() });
  get.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/approvals/requests') return { data: [request('req-ret', 'PurchaseReturn'), request('req-pi', 'PurchaseInvoice')] };
    return { data: [] };
  });
});

describe('ApprovalPanel resubmitTypes', () => {
  it('shows the resubmit action only on the types the page can reopen', async () => {
    const onResubmit = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ApprovalPanel onResubmit={onResubmit} resubmitTypes={['PurchaseReturn']} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Perlu Revisi' }));

    const buttons = await screen.findAllByRole('button', { name: /Edit & Ajukan Ulang/ });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onResubmit).toHaveBeenCalledWith(expect.objectContaining({ id: 'req-ret' }));
  });
});
