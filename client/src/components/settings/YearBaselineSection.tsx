/**
 * The accepted differences of a fiscal year in its close dialog (GET/POST /fiscal-years/:id/baseline), and for a
 * Super Admin the form that accepts new ones: a memo, and a reason per difference, at the amount shown.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatRupiah } from '@/lib/format';
import { isSuperAdmin } from '@/lib/permissions';
import { Field, LoadError, LoadingState } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { AcceptedDifference, type AcceptedDifferenceData } from './AcceptedDifference';
import { checkTitle } from './closeCheckTitle';

export interface BaselineItem {
  checkId: string;
  key: string;
  label: string;
  amount: string;
  covered: boolean;
  accepted: AcceptedDifferenceData | null;
}

interface YearBaseline { items: BaselineItem[] }

const REASON_MIN = 10;
/** Rows drawn per list; the rest is summed up. */
const SHOWN = 50;
const idOf = (item: BaselineItem) => `${item.checkId}/${item.key}`;
const baselineKey = (yearId: string) => ['fiscal-year-baseline', yearId];

export function YearBaselineSection({ yearId, onAccepted }: { yearId: string; onAccepted: () => void }) {
  const { t } = useTranslation('yearRepair');
  const query = useQuery<YearBaseline>({
    queryKey: baselineKey(yearId),
    queryFn: async () => (await api.get<YearBaseline>(`/fiscal-years/${yearId}/baseline`)).data,
    staleTime: 0,
  });
  if (query.isLoading) return <LoadingState label={t('baseline.loading')} />;
  if (!query.data) return <LoadError compact error={query.error} title={t('baseline.loadFailed')} onRetry={() => void query.refetch()} />;

  const accepted = query.data.items.filter((i) => i.accepted);
  const open = query.data.items.filter((i) => !i.covered);
  return (
    <>
      {accepted.length > 0 && <AcceptedList items={accepted} />}
      {open.length > 0 && isSuperAdmin() && <AcceptForm yearId={yearId} items={open} onAccepted={onAccepted} />}
    </>
  );
}

function ItemHead({ item }: { item: BaselineItem }) {
  const { t } = useTranslation('settings');
  return (
    <p className="text-sm">
      <span className="font-medium break-all text-foreground">{item.label}</span>{' '}
      <span className="text-xs text-muted-foreground">{checkTitle(t, item.checkId)}</span>
    </p>
  );
}

function More({ count }: { count: number }) {
  const { t } = useTranslation('yearRepair');
  return count > 0 ? <p className="text-xs text-muted-foreground">{t('baseline.more', { count })}</p> : null;
}

function AcceptedList({ items }: { items: BaselineItem[] }) {
  const { t } = useTranslation('yearRepair');
  return (
    <section aria-labelledby="accepted-differences" className="space-y-2 rounded-md border border-border p-3">
      <h3 id="accepted-differences" className="text-sm font-medium text-foreground">{t('baseline.title')}</h3>
      <p className="text-xs text-muted-foreground">{t('baseline.hint')}</p>
      <ul className="space-y-2">
        {items.slice(0, SHOWN).map((item) => (
          <li key={idOf(item)}>
            <ItemHead item={item} />
            <AcceptedDifference accepted={item.accepted!} current={item.amount} covered={item.covered} />
          </li>
        ))}
      </ul>
      <More count={items.length - SHOWN} />
    </section>
  );
}

function AcceptForm({ yearId, items, onAccepted }: { yearId: string; items: BaselineItem[]; onAccepted: () => void }) {
  const { t } = useTranslation('yearRepair');
  const queryClient = useQueryClient();
  const [memo, setMemo] = useState('');
  /** Item id -> its reason; an item in here is chosen. */
  const [reasons, setReasons] = useState<Readonly<Record<string, string>>>({});
  const chosen = items.filter((i) => idOf(i) in reasons);
  const ready = chosen.length > 0 && memo.trim() !== '' && chosen.every((i) => reasons[idOf(i)]!.trim().length >= REASON_MIN);

  const mutation = useMutation({
    mutationFn: async () => (await api.post<YearBaseline>(`/fiscal-years/${yearId}/baseline`, {
      memoNumber: memo.trim(),
      rows: chosen.map((i) => ({ checkId: i.checkId, key: i.key, amount: i.amount, reason: reasons[idOf(i)]!.trim() })),
    })).data,
    onSuccess: (data) => {
      queryClient.setQueryData(baselineKey(yearId), data);
      setReasons({});
      setMemo('');
      toast.success(t('baseline.accepted'));
      onAccepted();
    },
    onError: (err: { response?: { data?: { error?: string } } }) => {
      toast.error(err.response?.data?.error || t('baseline.acceptFailed'));
      void queryClient.invalidateQueries({ queryKey: baselineKey(yearId) });
    },
  });

  const toggle = (id: string, on: boolean) =>
    setReasons((prev) => (on ? { ...prev, [id]: '' } : Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id))));

  return (
    <section aria-labelledby="new-differences" className="space-y-3 rounded-md border border-border p-3">
      <div>
        <h3 id="new-differences" className="text-sm font-medium text-foreground">{t('baseline.newTitle')}</h3>
        <p className="text-xs text-muted-foreground">{t('baseline.newHint')}</p>
      </div>
      <ul className="space-y-3">
        {items.slice(0, SHOWN).map((item) => {
          const id = idOf(item);
          return (
            <li key={id} className="flex items-start gap-3">
              <Checkbox className="mt-1" checked={id in reasons} onCheckedChange={(on) => toggle(id, on === true)} aria-label={t('baseline.pick', { label: item.label })} />
              <div className="min-w-0 flex-1 space-y-1">
                <ItemHead item={item} />
                <p className="num text-xs text-muted-foreground">{formatRupiah(item.amount)}</p>
                {id in reasons && (
                  <Input
                    value={reasons[id]}
                    maxLength={500}
                    placeholder={t('baseline.reasonPlaceholder')}
                    aria-label={t('baseline.reasonFor', { label: item.label })}
                    onChange={(e) => setReasons((prev) => ({ ...prev, [id]: e.target.value }))}
                  />
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <More count={items.length - SHOWN} />
      {chosen.length > 0 && (
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t('baseline.memoLabel')} required className="min-w-48 flex-1">
            <Input value={memo} maxLength={100} onChange={(e) => setMemo(e.target.value)} />
          </Field>
          <Button type="button" variant="outline" disabled={!ready} loading={mutation.isPending} onClick={() => mutation.mutate()}>
            {t('baseline.accept', { count: chosen.length })}
          </Button>
        </div>
      )}
    </section>
  );
}
