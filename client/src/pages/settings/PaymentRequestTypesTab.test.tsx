// Advance types always require a settlement (plan step 10 PR-10.E2b/E3): the switch is locked on.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, defaults: {} } }));
vi.mock('@/lib/permissions', () => ({ can: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { PaymentRequestTypesTab } from './PaymentRequestTypesTab';

const type = (over: object) => ({
  id: 't-1', code: 'UM', name: 'Uang Muka', kind: 'CASH_ADVANCE', description: null, defaultExpenseAccountId: null,
  requiresAttachment: false, requiresSettlement: false, isActive: true, sortOrder: 10, ...over,
});

beforeEach(() => {
  get.mockReset().mockImplementation(async (url: string) => ({
    data: url === '/payment-request-types' ? [type({}), type({ id: 't-2', code: 'LAIN', name: 'Lain-lain', kind: 'OTHER' }), type({ id: 't-3', code: 'RB', name: 'Penggantian', kind: 'REIMBURSEMENT' })] : [],
  }));
  put.mockReset().mockResolvedValue({ data: {} });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PaymentRequestTypesTab />
    </QueryClientProvider>,
  );
});

const settlementSwitch = () => screen.getByRole('switch', { name: 'Wajib pertanggungjawaban' });

describe('PaymentRequestTypesTab: settlement of advance types', { timeout: 20_000 }, () => {
  it('locks the switch on for an advance and saves it on', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Ubah Uang Muka' }));
    expect(settlementSwitch()).toBeChecked();
    expect(settlementSwitch()).toHaveAttribute('aria-disabled', 'true');
    expect(settlementSwitch()).toHaveAccessibleDescription('Uang muka dan perjalanan dinas selalu wajib dipertanggungjawabkan.');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/payment-request-types/t-1', expect.objectContaining({ kind: 'CASH_ADVANCE', requiresSettlement: true })));
  });

  it('leaves the choice for the other kinds', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Ubah Lain-lain' }));
    expect(settlementSwitch()).not.toHaveAttribute('aria-disabled', 'true');
    expect(settlementSwitch()).not.toBeChecked();
  });

  it('sends it on when an advance type is only deactivated', async () => {
    fireEvent.click(await screen.findByRole('switch', { name: 'Nonaktifkan Uang Muka' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/payment-request-types/t-1', expect.objectContaining({ isActive: false, requiresSettlement: true })));
  });
});

describe('PaymentRequestTypesTab: proof of a reimbursement', { timeout: 20_000 }, () => {
  const attachmentSwitch = () => screen.getByRole('switch', { name: 'Wajib lampiran' });

  it('locks the switch on for a reimbursement and saves it on', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Ubah Penggantian' }));
    expect(attachmentSwitch()).toBeChecked();
    expect(attachmentSwitch()).toHaveAttribute('aria-disabled', 'true');
    expect(attachmentSwitch()).toHaveAccessibleDescription('Reimbursement selalu wajib melampirkan bukti.');
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/payment-request-types/t-3', expect.objectContaining({ kind: 'REIMBURSEMENT', requiresAttachment: true })));
  });

  it('leaves the choice for the other kinds', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Ubah Lain-lain' }));
    expect(attachmentSwitch()).not.toBeChecked();
    expect(attachmentSwitch()).not.toHaveAttribute('aria-disabled', 'true');
  });
});
