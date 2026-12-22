import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post, put, user, toastError } = vi.hoisted(() => ({
  post: vi.fn(), put: vi.fn(), user: { role: 'Admin' }, toastError: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ default: { post, put } }));
vi.mock('@/lib/permissions', () => ({ getStoredUser: () => user, can: () => true, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }));

import { AccountFormDialog } from './account-form-dialog';
import { buildCoaTree, type CoaAccount } from './coa-tree';
import { cashMappingsWith, offersCashMapping } from './cash-mapping';

const acc = (id: string, accountNumber: string, isGroup: boolean, children: CoaAccount[] = []) => ({
  id, accountNumber, name: `Akun ${accountNumber}`, accountType: 'ASSET', rootType: 'ASSET', isGroup, isActive: true,
  balance: 0, parentId: null, children,
}) as unknown as CoaAccount;

// 1.1 holds the CASH accounts 1.1.1 and 1.1.2; 1.2 holds none.
const tree = buildCoaTree([
  acc('g-11', '1.1', true, [acc('kas', '1.1.1', false), acc('bri', '1.1.2', false)]),
  acc('g-12', '1.2', true, [acc('ar', '1.2.1', false)]),
]);
const CASH = ['kas', 'bri'];

function renderCreate(parentIndex: number) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AccountFormDialog state={{ mode: 'create', parent: tree[parentIndex] }} onClose={vi.fn()} tree={tree} systemRoles={new Map()} cashAccountIds={CASH} />
    </QueryClientProvider>,
  );
}

const mapLabel = /Petakan sebagai Kas & Bank|Map as Cash & Bank/;

beforeEach(() => {
  vi.clearAllMocks();
  user.role = 'Admin';
  post.mockResolvedValue({ data: { id: 'bni' } });
  put.mockResolvedValue({ data: {} });
});

describe('cash mapping helpers (E2-R19)', () => {
  it('offers the option only for a new detail account under a group with a CASH child, to an Admin', () => {
    expect(offersCashMapping(tree[0], false, CASH, 'Admin')).toBe(true);
    expect(offersCashMapping(tree[1], false, CASH, 'Admin')).toBe(false);
    expect(offersCashMapping(tree[0], true, CASH, 'Admin')).toBe(false);
    expect(offersCashMapping(tree[0], false, CASH, 'Accountant')).toBe(false);
    expect(offersCashMapping(null, false, CASH, 'Admin')).toBe(false);
  });

  it('adds the account last and keeps the mapped accounts in order', () => {
    expect(cashMappingsWith(CASH, 'bni')).toEqual([
      { role: 'CASH', accountId: 'kas', sortOrder: 0 },
      { role: 'CASH', accountId: 'bri', sortOrder: 1 },
      { role: 'CASH', accountId: 'bni', sortOrder: 2 },
    ]);
  });
});

describe('AccountFormDialog map as Kas & Bank', () => {
  it('maps the new account to CASH through PUT /system-accounts when ticked', async () => {
    renderCreate(0);
    fireEvent.change(screen.getByPlaceholderText('1.1.6'), { target: { value: '1.1.10' } });
    fireEvent.change(screen.getByPlaceholderText(/Bank BNI/), { target: { value: 'Bank BNI' } });
    fireEvent.click(screen.getByLabelText(mapLabel));
    fireEvent.click(screen.getByRole('button', { name: /Simpan akun|Save account/ }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/coa', { accountNumber: '1.1.10', name: 'Bank BNI', isGroup: false, parentId: 'g-11' });
    expect(put).toHaveBeenCalledWith('/system-accounts', { mappings: cashMappingsWith(CASH, 'bni') });
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does not map when left unticked, and reports a failed mapping without losing the account', async () => {
    renderCreate(0);
    fireEvent.change(screen.getByPlaceholderText('1.1.6'), { target: { value: '1.1.10' } });
    fireEvent.change(screen.getByPlaceholderText(/Bank BNI/), { target: { value: 'Bank BNI' } });
    fireEvent.click(screen.getByRole('button', { name: /Simpan akun|Save account/ }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(put).not.toHaveBeenCalled();

    put.mockRejectedValueOnce({ response: { data: { error: 'Hanya Admin yang dapat mengubah konfigurasi akun sistem.' } } });
    renderCreate(0);
    fireEvent.change(screen.getAllByPlaceholderText('1.1.6').at(-1)!, { target: { value: '1.1.11' } });
    fireEvent.change(screen.getAllByPlaceholderText(/Bank BNI/).at(-1)!, { target: { value: 'Bank BSI' } });
    fireEvent.click(screen.getAllByLabelText(mapLabel).at(-1)!);
    fireEvent.click(screen.getAllByRole('button', { name: /Simpan akun|Save account/ }).at(-1)!);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Hanya Admin yang dapat mengubah konfigurasi akun sistem.'));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('hides the option under a group without CASH accounts and for a non-Admin', () => {
    renderCreate(1);
    expect(screen.queryByLabelText(mapLabel)).toBeNull();
    user.role = 'Accountant';
    renderCreate(0);
    expect(screen.queryByLabelText(mapLabel)).toBeNull();
  });
});
