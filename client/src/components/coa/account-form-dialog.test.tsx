import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post, put, user, toastError } = vi.hoisted(() => ({
  post: vi.fn(), put: vi.fn(), user: { role: 'Admin' }, toastError: vi.fn(),
}));
const invalidated = vi.hoisted(() => [] as unknown[]);
vi.mock('@/lib/api', () => ({ default: { post, put } }));
vi.mock('@/lib/permissions', () => ({ getStoredUser: () => user, can: () => true, cap: () => true }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }));

import { AccountFormDialog } from './account-form-dialog';
import { buildCoaTree, type CoaAccount } from './coa-tree';
import { offersCashMapping } from './cash-mapping';
import { CASH_ACCOUNTS_QUERY_KEY } from '@/hooks/useCashAccounts';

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
  const invalidate = qc.invalidateQueries.bind(qc);
  vi.spyOn(qc, 'invalidateQueries').mockImplementation((filters) => {
    invalidated.push(filters?.queryKey);
    return invalidate(filters);
  });
  return render(
    <QueryClientProvider client={qc}>
      <AccountFormDialog state={{ mode: 'create', parent: tree[parentIndex] }} onClose={vi.fn()} tree={tree} systemRoles={new Map()} cashAccountIds={CASH} />
    </QueryClientProvider>,
  );
}

const mapLabel = /Petakan sebagai Kas & Bank|Map as Cash & Bank/;

beforeEach(() => {
  vi.clearAllMocks();
  invalidated.length = 0;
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
});

describe('AccountFormDialog map as Kas & Bank', () => {
  it('asks POST /coa to add the CASH mapping (never a client-built CASH list) and refreshes the cash pickers', async () => {
    renderCreate(0);
    fireEvent.change(screen.getByPlaceholderText('1.1.6'), { target: { value: '1.1.10' } });
    fireEvent.change(screen.getByPlaceholderText(/Bank BNI/), { target: { value: 'Bank BNI' } });
    fireEvent.click(screen.getByLabelText(mapLabel));
    fireEvent.click(screen.getByRole('button', { name: /Simpan akun|Save account/ }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/coa', { accountNumber: '1.1.10', name: 'Bank BNI', isGroup: false, parentId: 'g-11', reportGroup: null, cashFlowCategory: null, mapAsCash: true });
    expect(put).not.toHaveBeenCalled();
    await waitFor(() => expect(invalidated).toEqual(expect.arrayContaining([['coa'], ['system-accounts'], CASH_ACCOUNTS_QUERY_KEY])));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does not map when left unticked', async () => {
    renderCreate(0);
    fireEvent.change(screen.getByPlaceholderText('1.1.6'), { target: { value: '1.1.10' } });
    fireEvent.change(screen.getByPlaceholderText(/Bank BNI/), { target: { value: 'Bank BNI' } });
    fireEvent.click(screen.getByRole('button', { name: /Simpan akun|Save account/ }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/coa', { accountNumber: '1.1.10', name: 'Bank BNI', isGroup: false, parentId: 'g-11', reportGroup: null, cashFlowCategory: null });
    await waitFor(() => expect(invalidated).toEqual([['coa']]));
  });

  it('hides the option under a group without CASH accounts and for a non-Admin', () => {
    renderCreate(1);
    expect(screen.queryByLabelText(mapLabel)).toBeNull();
    user.role = 'Accountant';
    renderCreate(0);
    expect(screen.queryByLabelText(mapLabel)).toBeNull();
  });
});
