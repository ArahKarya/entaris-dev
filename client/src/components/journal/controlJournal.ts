/** What a journal on a control account needs before it can be posted (rule 40); fields in ControlJournalFields. */
import { useQuery } from '@tanstack/react-query';
import api from '@/lib/api';

export const REASON_MIN = 10;

interface ControlAccount { accountId: string; kind: string }

export interface ControlJournalInput {
  reason: string;
  originFiscalYearId: string;
}

export const EMPTY_CONTROL: ControlJournalInput = { reason: '', originFiscalYearId: '' };

export interface ControlNeed {
  reason: boolean;
  year: boolean;
}

/** What the chosen accounts ask for, by GET /journals/control-accounts. */
export function useControlNeed(accountIds: readonly string[], enabled: boolean): ControlNeed {
  const { data } = useQuery({
    queryKey: ['accounts-list', 'journal-control'],
    queryFn: async () => (await api.get<{ data: ControlAccount[] }>('/journals/control-accounts')).data.data,
    enabled,
  });
  const touched = (Array.isArray(data) ? data : []).filter((a) => accountIds.includes(a.accountId));
  return { reason: touched.length > 0, year: touched.some((a) => a.kind === 'RETAINED_EARNINGS') };
}

export const controlComplete = (need: ControlNeed, value: ControlJournalInput): boolean =>
  (!need.reason || value.reason.trim().length >= REASON_MIN) && (!need.year || value.originFiscalYearId !== '');

/** The request fields; nothing for a journal that touches no control account. */
export const controlBody = (need: ControlNeed, value: ControlJournalInput): { controlReason?: string; originFiscalYearId?: string } => ({
  ...(need.reason ? { controlReason: value.reason.trim() } : {}), ...(need.year ? { originFiscalYearId: value.originFiscalYearId } : {}),
});
