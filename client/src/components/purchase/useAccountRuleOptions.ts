/** The accounts a posting rule accepts (GET /coa/flat?rule=...) as picker options; null while loading. */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';

export function useAccountRuleOptions(rule: string, enabled: boolean): { value: string; label: string }[] | null {
  const { data } = useQuery({
    queryKey: ['coa-flat', rule],
    queryFn: async () => (await api.get<{ id: string; accountNumber: string; name: string }[]>('/coa/flat', { params: { rule } })).data,
    enabled,
  });
  return useMemo(() => data?.map((a) => ({ value: a.id, label: `${a.accountNumber} · ${a.name}` })) ?? null, [data]);
}
