import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { post, put } = vi.hoisted(() => ({ post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { post, put } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AccountFormDialog, type AccountDialogState } from './account-form-dialog';
import type { CoaAccount, CoaNode, ResolvedAttribute } from './coa-tree';

const attr = (value: string | null, source: ResolvedAttribute['source'], from: string | null): ResolvedAttribute => ({ value, source, from });

function node(account: Partial<CoaAccount> & { accountNumber: string; rootType: string }, isGroup = false): CoaNode {
  const full = { id: `id-${account.accountNumber}`, name: `Akun ${account.accountNumber}`, accountType: account.rootType, isGroup, isActive: true, balance: 0, parentId: null, locked: false, ...account } as CoaAccount;
  return {
    id: full.id, accountNumber: full.accountNumber, name: full.name, rootType: full.rootType, isGroup, isActive: true,
    balance: 0, subtotal: 0, shown: 0, shownSubtotal: 0, periodYearName: null, depth: 0, parentId: null, account: full, children: [],
  };
}

const fixedAssets = node({
  accountNumber: '1.6', rootType: 'ASSET', reportGroup: 'NON_CURRENT_ASSET', cashFlowCategory: 'INVESTING',
  reportAttributes: { reportGroup: attr('NON_CURRENT_ASSET', 'OWN', '1.6'), cashFlowCategory: attr('INVESTING', 'OWN', '1.6') },
}, true);

function renderDialog(state: AccountDialogState) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AccountFormDialog state={state} onClose={vi.fn()} tree={[fixedAssets]} systemRoles={new Map()} />
    </QueryClientProvider>,
  );
}

const save = () => fireEvent.click(screen.getByRole('button', { name: /simpan|save/i }));

beforeEach(() => {
  vi.clearAllMocks();
  post.mockResolvedValue({ data: {} });
  put.mockResolvedValue({ data: {} });
});

describe('AccountFormDialog report attributes (E2-R22)', () => {
  it('shows what a new account under 1.6 inherits and sends null (inherit) for both', async () => {
    renderDialog({ mode: 'create', parent: fixedAssets });
    expect(screen.getAllByText(/(Akan mewarisi|Will inherit) .*\((dari|from) 1\.6\)/)).toHaveLength(2);
    fireEvent.change(screen.getByPlaceholderText(/Bank BNI/), { target: { value: 'Mesin Baru' } });
    fireEvent.change(screen.getByPlaceholderText('1.1.6'), { target: { value: '1.6.9' } });
    save();
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/coa', expect.objectContaining({
        accountNumber: '1.6.9', parentId: 'id-1.6', reportGroup: null, cashFlowCategory: null,
      })),
    );
  });

  it('shows the own and the inherited value of an account and leaves them out of a rename', async () => {
    const tax = node({
      accountNumber: '6.17', rootType: 'EXPENSE', reportGroup: 'INCOME_TAX', cashFlowCategory: null,
      reportAttributes: { reportGroup: attr('INCOME_TAX', 'OWN', '6.17'), cashFlowCategory: attr('OPERATING', 'INHERITED', '6') },
    });
    renderDialog({ mode: 'edit', node: tax });
    expect(screen.getByText(/(Diatur di akun ini|Set on this account)/)).toBeTruthy();
    expect(screen.getByText(/(diwarisi dari|inherited from) 6\)/)).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue('Akun 6.17'), { target: { value: 'Beban PPh Badan' } });
    save();
    await waitFor(() => expect(put).toHaveBeenCalledWith('/coa/id-6.17', { name: 'Beban PPh Badan' }));
  });

  it('drops an own group that no longer fits after a number change re-types the account', async () => {
    const expense = node({
      accountNumber: '6.30', rootType: 'EXPENSE', reportGroup: 'OPERATING_EXPENSE', cashFlowCategory: 'OPERATING',
      reportAttributes: { reportGroup: attr('OPERATING_EXPENSE', 'OWN', '6.30'), cashFlowCategory: attr('OPERATING', 'OWN', '6.30') },
    });
    renderDialog({ mode: 'edit', node: expense });
    fireEvent.change(screen.getByDisplayValue('6.30'), { target: { value: '7.30' } });
    save();
    await waitFor(() => expect(put).toHaveBeenCalledWith('/coa/id-6.30', { accountNumber: '7.30', reportGroup: null }));
  });

  it('says when an account is unclassified', () => {
    const orphan = node({
      accountNumber: '1.9', rootType: 'ASSET', reportGroup: null, cashFlowCategory: null,
      reportAttributes: { reportGroup: attr(null, null, null), cashFlowCategory: attr(null, null, null) },
    });
    renderDialog({ mode: 'edit', node: orphan });
    expect(screen.getAllByText(/(Belum diklasifikasi|Unclassified):/)).toHaveLength(2);
  });
});
