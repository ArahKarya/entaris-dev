import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';
import type { OpnameLimit, OpnameLimits } from './opnameLimit';

interface Response { months: number; reasonMin: number; items?: OpnameLimit[] }

/** The normal limits of a count of this warehouse and day, of our own or a Customer's (`consigned`) goods; `limits` stays undefined until they are read. */
export function useOpnameLimits(warehouseId: string, date: string, enabled: boolean, consigned = false): { limits: OpnameLimits | undefined; refetch: () => unknown } {
  const { data, refetch } = useQuery({
    queryKey: ['stock-opname', 'limits', warehouseId, date],
    queryFn: async (): Promise<OpnameLimits | null> => {
      const { months, reasonMin, items } = (await api.get<Response>('/stock-opname/shrinkage', { params: { warehouseId, date } })).data;
      return items ? { months, reasonMin, byItem: Object.fromEntries(items.map((i) => [i.itemId, i])) } : null;
    },
    enabled: enabled && Boolean(warehouseId),
  });
  const limits = useMemo(() => (data && consigned ? { ...data, everyDifference: true } : data ?? undefined), [data, consigned]);
  return { limits, refetch };
}
