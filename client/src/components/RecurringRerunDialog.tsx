/** Posts one past due day of a recurring template again: its journal was cancelled, or the schedule once skipped it (POST /recurring/:id/execute { occurrenceDate }). */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate } from '@/lib/format';
import { subKey } from '@/lib/idempotency';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, DateInput, Field } from '@/components/shared';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface Props {
  /** The template, or null while the dialog is closed. */
  template: { id: string; name: string; cancelledDueDays: string[] } | null;
  onClose: () => void;
}

interface ExecuteResult {
  code?: string;
  result?: { entryNumber?: string };
}

interface FormState {
  /** Template the form was filled for: another one, or a reopened dialog, starts empty. */
  session: string | undefined;
  day: string;
  showRequired: boolean;
  /** The server's message naming nearby journals that may already cover `day`; the next confirm overrules it. */
  doubt: string | null;
}

const emptyForm = (session: string | undefined): FormState => ({ session, day: '', showRequired: false, doubt: null });

type ApiError = { response?: { data?: { error?: string; code?: string } } };

const RecurringRerunDialog = ({ template, onClose }: Props) => {
  const { t } = useTranslation('finance');
  const queryClient = useQueryClient();
  const { key: idempotencyKey } = useIdempotencyKey(template?.id);
  const [form, setForm] = useState(() => emptyForm(template?.id));
  if (form.session !== template?.id) setForm(emptyForm(template?.id)); // React's "previous props" pattern
  const { day, showRequired, doubt } = form;
  const chooseDay = (value: string) => setForm({ ...emptyForm(template?.id), day: value });

  const run = useMutation({
    mutationFn: async (confirmDoubtful: boolean) =>
      (await api.post(
        `/recurring/${template!.id}/execute`,
        { occurrenceDate: day, ...(confirmDoubtful && { confirmDoubtful }) },
        { idempotencyKey: subKey(idempotencyKey, confirmDoubtful ? `${day}:confirmed` : day) },
      )).data as ExecuteResult,
    onSuccess: ({ code, result }) => {
      if (code === 'RECURRING_ALREADY_RAN') toast.info(t('recurringTransactions.toast.alreadyRan'));
      else toast.success(t('recurringTransactions.rerun.done', { number: result?.entryNumber ?? '', date: formatDate(day) }));
    },
    onError: (e) => {
      const { code, error } = (e as ApiError).response?.data ?? {};
      if (code === 'RECURRING_OCCURRENCE_DOUBTFUL' && error) setForm((f) => ({ ...f, doubt: error }));
      else toast.error(error || t('recurringTransactions.toast.executeFailed'));
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['recurring-templates'] }),
  });

  const confirm = async () => {
    if (!day) {
      setForm((f) => ({ ...f, showRequired: true }));
      throw new Error('No due day chosen'); // keeps the dialog open
    }
    await run.mutateAsync(doubt !== null);
  };

  const cancelledDays = template?.cancelledDueDays ?? [];

  return (
    <ConfirmDialog
      open={template !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t('recurringTransactions.rerun.title')}
      description={t('recurringTransactions.rerun.description', { name: template?.name ?? '' })}
      confirmLabel={doubt ? t('recurringTransactions.rerun.confirmDoubtful') : t('recurringTransactions.rerun.confirm')}
      tone={doubt ? 'danger' : 'default'}
      loading={run.isPending}
      onConfirm={confirm}
    >
      {cancelledDays.length > 0 && (
        <div className="space-y-1.5">
          <p id="rerun-cancelled" className="text-sm font-medium text-foreground">{t('recurringTransactions.rerun.cancelledLabel')}</p>
          <div role="group" aria-labelledby="rerun-cancelled" className="flex max-h-32 flex-wrap gap-2 overflow-y-auto">
            {cancelledDays.map((cancelled) => (
              <Button
                key={cancelled}
                type="button"
                size="sm"
                variant={cancelled === day ? 'primary' : 'outline'}
                aria-pressed={cancelled === day}
                disabled={run.isPending}
                onClick={() => chooseDay(cancelled)}
              >
                {formatDate(cancelled)}
              </Button>
            ))}
          </div>
        </div>
      )}
      <Field
        label={t('recurringTransactions.rerun.day')}
        hint={t('recurringTransactions.rerun.dayHint')}
        error={showRequired ? t('recurringTransactions.rerun.dayRequired') : undefined}
        required
      >
        <DateInput value={day} onChange={chooseDay} disabled={run.isPending} />
      </Field>
      {doubt && <p role="alert" className="text-sm text-danger-text">{doubt}</p>}
    </ConfirmDialog>
  );
};

export default RecurringRerunDialog;
