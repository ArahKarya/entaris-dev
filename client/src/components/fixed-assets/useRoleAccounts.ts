import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import type { CoaOption } from './types';

type Mapping = { accountId: string; accountNumber: string; accountName: string };

export interface RoleAccounts {
  asset: CoaOption[];
  accumulated: CoaOption[];
  expense: CoaOption[];
}

/** The accounts an asset may use: those mapped to its three roles in System Accounts, which the server requires. */
export function useRoleAccounts(enabled: boolean) {
  const query = useQuery({
    queryKey: ['system-accounts'],
    queryFn: async () => (await api.get<{ mappings: Record<string, Mapping[]> }>('/system-accounts')).data,
    enabled,
  });
  const mappings = query.data?.mappings;
  const accounts = useMemo((): RoleAccounts => {
    const of = (role: string) => (mappings?.[role] ?? []).map((m) => ({ id: m.accountId, accountNumber: m.accountNumber, name: m.accountName }));
    return { asset: of('FIXED_ASSET'), accumulated: of('ACCUM_DEPRECIATION'), expense: of('DEPRECIATION_EXPENSE') };
  }, [mappings]);
  return { accounts, isLoading: enabled && query.isPending, isError: query.isError };
}
