// The cash and bank accounts a form may offer (E2-R19): the active detail accounts mapped to Kas & Bank
// in Settings > System Accounts, matched by id on the server (GET /coa/flat?rule=payment_account).
// The server refuses any other account (CASH_ACCOUNT_NOT_MAPPED), so no picker filters by number.
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';

export interface CashAccount {
  id: string;
  accountNumber: string;
  name: string;
  accountType: string;
  rootType?: string;
  isGroup: boolean;
  balance?: number | string;
}

/** A stable empty list for `const { data = NO_CASH_ACCOUNTS }`, so memo dependencies stay put while loading. */
export const NO_CASH_ACCOUNTS: readonly CashAccount[] = [];

/** Query key shared with the payment and deposit forms that read the same list. */
export const CASH_ACCOUNTS_QUERY_KEY = ['coa-flat', 'payment_account'] as const;

export async function fetchCashAccounts(): Promise<CashAccount[]> {
  const res = await api.get('/coa/flat', { params: { rule: 'payment_account' } });
  const all: CashAccount[] = Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
  return all.filter((a) => !a.isGroup);
}

/** The CASH-mapped accounts; `data` is undefined while loading. */
export function useCashAccounts(enabled = true) {
  return useQuery({ queryKey: CASH_ACCOUNTS_QUERY_KEY, queryFn: fetchCashAccounts, enabled });
}
