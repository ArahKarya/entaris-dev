/**
 * Reopening a closed fiscal year for corrections (Super Admin): a reason and the days to open. The lock date
 * stays; the year can be corrected and closed again until its last day (lastReopenDay of GET /fiscal-years).
 * A year that has not ended was closed by mistake: it opens as a whole, so no days are asked.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Unlock } from 'lucide-react';
import { toast } from 'sonner';
import api from '@/lib/api';
import { todayLocal, toLocalIsoDate } from '@/lib/date';
import { showDay } from '@/lib/periodLock';
import { DateInput, Field } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';

const REASON_MIN = 10;
const REASON_MAX = 500;

export interface ReopenableYear {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  /** Last day (YYYY-MM-DD) on which the year may be reopened. */
  lastReopenDay: string;
}

export function FiscalYearReopenDialog({ year, onClose }: { year: ReopenableYear | null; onClose: () => void }) {
  return year && <ReopenForm key={year.id} year={year} onClose={onClose} />;
}

function ReopenForm({ year, onClose }: { year: ReopenableYear; onClose: () => void }) {
  const { t } = useTranslation('yearRepair');
  const queryClient = useQueryClient();
  const first = toLocalIsoDate(new Date(year.startDate));
  const last = toLocalIsoDate(new Date(year.endDate));
  const running = todayLocal() <= last;
  const [fromDay, setFromDay] = useState(first);
  const [untilDay, setUntilDay] = useState(last);
  const [reason, setReason] = useState('');
  const [submitted, setSubmitted] = useState(false);

  const mutation = useMutation({
    mutationFn: () => api.post(`/fiscal-years/${year.id}/reopen`, { reason: reason.trim(), ...(running ? {} : { fromDay, untilDay }) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['fiscal-years'] });
      toast.success(t('year.reopened'));
      onClose();
    },
    onError: (err: { response?: { data?: { error?: string } } }) => toast.error(err.response?.data?.error || t('year.reopenFailed')),
  });

  const daysValid = running || (fromDay >= first && fromDay <= untilDay && untilDay <= last);
  const reasonValid = reason.trim().length >= REASON_MIN;
  const submit = () => {
    setSubmitted(true);
    if (daysValid && reasonValid) mutation.mutate();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{t('year.reopenTitle', { name: year.name })}</DialogTitle>
          <DialogDescription>{running ? t('year.runningDescription') : t('year.reopenDescription', { date: showDay(year.lastReopenDay, '') })}</DialogDescription>
        </DialogHeader>
        <form id="reopen-year-form" noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <p className="text-sm text-muted-foreground">{t(running ? 'year.runningLock' : 'year.lockStays')}</p>
          {!running && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('year.fromDay')} required error={submitted && !daysValid ? t('year.daysInvalid') : undefined}>
                <DateInput value={fromDay} onChange={setFromDay} min={first} max={last} />
              </Field>
              <Field label={t('year.untilDay')} required>
                <DateInput value={untilDay} onChange={setUntilDay} min={first} max={last} />
              </Field>
            </div>
          )}
          <Field label={t('year.reason')} required error={submitted && !reasonValid ? t('year.reasonShort') : undefined}>
            <Textarea value={reason} rows={2} maxLength={REASON_MAX} placeholder={t('year.reasonPlaceholder')} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>{t('year.cancel')}</Button>
          <Button type="submit" form="reopen-year-form" variant="danger" loading={mutation.isPending}>
            <Unlock aria-hidden /> {t('year.reopen')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
