import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import { ProductionApprovalView } from './ProductionApprovalView';

// E7-R2: "awaiting decision" counts what the decider can decide: not their own request, nor one that
// waits for another role.

const row = (id: string, requestedBy: string, requiredRole: string | null = null) => ({
  id, documentType: 'ProductionRun', status: 'Pending', amount: 100, requestedBy, requiredRole,
  requester: { fullName: 'Staf', role: 'StaffProduksi' }, createdAt: new Date().toISOString(),
});

describe('ProductionApprovalView', () => {
  it('counts only the requests the decider can decide', async () => {
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k === 'user'
        ? JSON.stringify({ id: 'u-acc', role: 'Accountant', permissions: { approvals: { view: true, edit: true } }, caps: ['approval.decide'] })
        : null),
      setItem: vi.fn(), removeItem: vi.fn(),
    });
    get.mockImplementation(async (_url: string, opts: { params: { status: string } }) => ({
      data: opts.params.status === 'Pending' ? [row('a', 'u-staff'), row('b', 'u-acc'), row('c', 'u-staff', 'Direktur')] : [],
    }));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ProductionApprovalView>
          <div />
        </ProductionApprovalView>
      </QueryClientProvider>,
    );
    const metric = (await screen.findByText('Menunggu keputusan')).parentElement!;
    expect(await screen.findByText('1')).toBeInTheDocument();
    expect(metric).toHaveTextContent('1');
  });
});
