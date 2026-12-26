/** Finance reviews the waiting due days of one recurring template, then confirms them (POST /recurring/:id/catch-up). */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { ScrollBody } from '@/components/ui/scroll-box';
import { formatDate } from '@/lib/format';
import { ConfirmDialog } from '@/components/shared';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface CatchUpPreview {
  until: string;
  rows: { dueDay: string; postingDay: string | null; moved: boolean; error: string | null }[];
  total: number;
  truncated: boolean;
}

interface CatchUpResult {
  posted: { dueDay: string }[];
  failed: { dueDay: string | null; error: string } | null;
}

interface Props {
  /** The template being caught up, or null while the dialog is closed. */
  template: { id: string; name: string } | null;
  onClose: () => void;
}

const errorMessage = (e: unknown, fallback: string) =>
  (e as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;

const RecurringCatchUpDialog = ({ template, onClose }: Props) => {
  const { t } = useTranslation('finance');
  const queryClient = useQueryClient();
  const { key: idempotencyKey } = useIdempotencyKey(template?.id);

  const preview = useQuery({
    queryKey: ['recurring-catch-up', template?.id],
    queryFn: async () => (await api.post(`/recurring/${template!.id}/catch-up`, { dryRun: true })).data as CatchUpPreview,
    enabled: template !== null,
    gcTime: 0,
    retry: false,
  });
  const data = template ? preview.data : undefined;

  const run = useMutation({
    // `until` comes from the preview, so a run never posts a due day that was not listed.
    mutationFn: async (until: string) =>
      (await api.post(`/recurring/${template!.id}/catch-up`, { until }, { idempotencyKey })).data as CatchUpResult,
    onSuccess: ({ posted, failed }) => {
      if (failed) {
        toast.error(t('recurringTransactions.catchUp.stopped', {
          count: posted.length, date: failed.dueDay ? formatDate(failed.dueDay) : '—', error: failed.error,
        }));
      } else toast.success(t('recurringTransactions.catchUp.done', { count: posted.length }));
    },
    onError: (e) => toast.error(errorMessage(e, t('recurringTransactions.catchUp.failed'))),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['recurring-templates'] }),
  });

  const confirm = () => {
    if (!data || data.rows.length === 0) return undefined;
    return run.mutateAsync(data.until);
  };

  return (
    <ConfirmDialog
      open={template !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t('recurringTransactions.catchUp.title')}
      description={t('recurringTransactions.catchUp.description', { name: template?.name ?? '' })}
      confirmLabel={data ? t('recurringTransactions.catchUp.confirm', { count: data.rows.length }) : t('recurringTransactions.catchUp.confirmIdle')}
      loading={preview.isFetching || run.isPending}
      onConfirm={confirm}
    >
      {preview.error && (
        <p role="alert" className="text-sm text-danger-text">
          {errorMessage(preview.error, t('recurringTransactions.catchUp.previewFailed'))}
        </p>
      )}
      {data && data.rows.length === 0 && <p className="text-sm text-muted-foreground">{t('recurringTransactions.catchUp.none')}</p>}
      {data && data.rows.length > 0 && (
        <ScrollBody label={t('recurringTransactions.catchUp.listLabel')} className="max-h-60 flex-none rounded-lg border border-border">
          <ul aria-label={t('recurringTransactions.catchUp.listLabel')} className="divide-y divide-border text-sm">
            {data.rows.map((row) => (
              <li key={row.dueDay} className="px-3 py-2">
                <span className="num text-foreground">{formatDate(row.dueDay)}</span>
                {row.moved && row.postingDay && (
                  <span className="block text-xs text-warning-text">
                    {t('recurringTransactions.catchUp.moved', { date: formatDate(row.postingDay) })}
                  </span>
                )}
                {row.error && <span className="block text-xs text-danger-text">{row.error}</span>}
              </li>
            ))}
          </ul>
        </ScrollBody>
      )}
      {data?.truncated && (
        <p className="text-xs text-muted-foreground">
          {t('recurringTransactions.catchUp.truncated', { shown: data.rows.length, total: data.total })}
        </p>
      )}
    </ConfirmDialog>
  );
};

export default RecurringCatchUpDialog;
