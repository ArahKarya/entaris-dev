import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/lib/api', () => ({ default: { post: vi.fn(), defaults: {} } }));

import { PayDialog } from './PayDialog';
import { accruedReimbursement, advanceDetail } from './testFixtures';

const open = (request: ReturnType<typeof advanceDetail>) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PayDialog request={request} cashAccounts={[]} advanceAccountLabel="1.5.6" onClose={() => undefined} onPaid={() => undefined} />
    </QueryClientProvider>,
  );

describe('PayDialog of a reimbursement', () => {
  it('booked on approval: debits the payable and names the earliest payment date', () => {
    open(advanceDetail(accruedReimbursement));
    expect(screen.getByText('2.2.8 · Hutang Reimburse Karyawan')).toBeInTheDocument();
    expect(screen.queryByText('6.1 · Perjalanan Dinas')).not.toBeInTheDocument();
    expect(screen.getByText('Mulai 30 Sep 2026, tanggal hutang reimburse dibukukan.')).toBeInTheDocument();
  });

  it('not booked yet: debits the expense account', () => {
    open(advanceDetail({ ...accruedReimbursement, accrual: null }));
    expect(screen.getByText('6.1 · Perjalanan Dinas')).toBeInTheDocument();
    expect(screen.queryByText(/hutang reimburse dibukukan/)).not.toBeInTheDocument();
  });
});
