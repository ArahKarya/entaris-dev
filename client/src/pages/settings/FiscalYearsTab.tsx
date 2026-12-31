import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Calendar, Lock, Unlock, Plus, CheckCircle2, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { formatDate, formatDateTime } from '@/lib/format';
import api from '../../lib/api';
import { todayLocal } from '../../lib/date';
import { can, cap, isSuperAdmin } from '../../lib/permissions';
import { showDay } from '../../lib/periodLock';
import { cn } from '../../lib/utils';
import { DateInput, EmptyState, Field, LoadError, LoadingState, StatusBadge } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { SettingsCard } from '../../components/settings/SettingsCard';
import { PeriodLockCard } from '../../components/settings/PeriodLockCard';
import { FiscalYearCloseDialog } from '../../components/settings/FiscalYearCloseDialog';
import { FiscalYearReopenDialog } from '../../components/settings/FiscalYearReopenDialog';

interface FiscalYear {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  isClosed: boolean;
  closedAt: string | null;
  /** Last day (YYYY-MM-DD) on which the year may be reopened and corrected. */
  lastReopenDay: string;
  /** Set while the year is open again for corrections. */
  reopenedFrom?: string | null;
  reopenedUntilDay?: string | null;
  reopenDeadline?: string | null;
}

interface NewYearForm { name: string; startDate: string; endDate: string }
type NewYearErrors = Partial<Record<keyof NewYearForm, string>>;

const EMPTY_FORM: NewYearForm = { name: '', startDate: '', endDate: '' };

function validate(f: NewYearForm, t: TFunction<'settings'>): NewYearErrors {
  const errors: NewYearErrors = {};
  if (!f.name.trim()) errors.name = t('fiscal.errors.nameRequired');
  if (!f.startDate) errors.startDate = t('fiscal.errors.startRequired');
  if (!f.endDate) errors.endDate = t('fiscal.errors.endRequired');
  else if (f.startDate && f.endDate <= f.startDate) errors.endDate = t('fiscal.errors.endAfterStart');
  return errors;
}

const fmtDate = (d: string) => formatDate(d, 'medium');

const dayOf = (iso: string | null | undefined) => showDay(iso?.slice(0, 10) ?? null, '');

function OpenForCorrection({ year }: { year: FiscalYear }) {
  const { t } = useTranslation('yearRepair');
  return (
    <div className="mt-3 space-y-1 text-xs text-muted-foreground">
      <StatusBadge label={t('year.openForCorrection', { date: dayOf(year.reopenDeadline) })} tone="warning" />
      <p>{t('year.openDays', { from: dayOf(year.reopenedFrom), until: dayOf(year.reopenedUntilDay) })}</p>
    </div>
  );
}

/** The reopen button with its last day; past that day the button is off and says where corrections go. */
function ReopenAction({ year, onReopen }: { year: FiscalYear; onReopen: () => void }) {
  const { t } = useTranslation('yearRepair');
  const passed = todayLocal() > year.lastReopenDay;
  return (
    <div className="mt-4 space-y-2">
      <Button variant="outline" size="sm" className="w-full" onClick={onReopen} disabled={passed}>
        <Unlock aria-hidden /> {t('year.reopen')}
      </Button>
      <p className="text-xs text-muted-foreground">
        {t(passed ? 'year.deadlinePassed' : 'year.deadline', { date: showDay(year.lastReopenDay, '') })}
      </p>
    </div>
  );
}

export const FiscalYearsTab: React.FC = () => {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const canEdit = can('settings', 'edit');
  const canClose = canEdit && cap('doc.cancel');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [form, setForm] = useState<NewYearForm>(EMPTY_FORM);
  const [submitted, setSubmitted] = useState(false);
  const [confirmClose, setConfirmClose] = useState<FiscalYear | null>(null);
  const [confirmReopen, setConfirmReopen] = useState<FiscalYear | null>(null);

  const { data: years, isLoading, isLoadingError, error, refetch } = useQuery<FiscalYear[]>({
    queryKey: ['fiscal-years'],
    queryFn: async () => { const res = await api.get('/fiscal-years'); return res.data; },
  });

  const createMutation = useMutation({
    mutationFn: async (d: NewYearForm) => api.post('/fiscal-years', d),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fiscal-years'] });
      setIsModalOpen(false);
      setForm(EMPTY_FORM);
      setSubmitted(false);
      toast.success(t('fiscal.toast.created'));
    },
    onError: (error: any) => toast.error(error.response?.data?.error || t('fiscal.toast.createError')),
  });

  const errors = submitted ? validate(form, t) : {};
  const setField = (key: keyof NewYearForm) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((prev) => ({ ...prev, [key]: e.target.value }));

  const setDay = (key: 'startDate' | 'endDate') => (day: string) => setForm((prev) => ({ ...prev, [key]: day }));

  const handleCreate = () => {
    setSubmitted(true);
    if (Object.keys(validate(form, t)).length > 0) return;
    createMutation.mutate(form);
  };

  const openModal = () => { setForm(EMPTY_FORM); setSubmitted(false); setIsModalOpen(true); };

  return (
    <div className="space-y-5">
      <SettingsCard
        title={t('fiscal.title')}
        description={t('fiscal.description')}
        actions={canEdit && !isLoadingError && (
          <Button onClick={openModal}>
            <Plus aria-hidden /> {t('fiscal.new')}
          </Button>
        )}
      >
        {isLoading ? (
          <LoadingState label={t('fiscal.loading')} />
        ) : isLoadingError ? (
          <LoadError compact error={error} onRetry={() => void refetch()} />
        ) : !years || years.length === 0 ? (
          <EmptyState compact icon={Calendar} title={t('fiscal.empty.title')} description={t('fiscal.empty.description')} />
        ) : (
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {years.map((year) => (
              <li
                key={year.id}
                className={cn('flex flex-col rounded-lg border border-border p-4', year.isClosed ? 'bg-muted/40' : 'bg-card')}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="flex size-8 items-center justify-center rounded-md bg-muted text-muted-foreground">
                      {year.isClosed ? <Lock className="size-4" aria-hidden /> : <Unlock className="size-4 text-primary" aria-hidden />}
                    </span>
                    <h4 className="font-heading text-base font-semibold text-foreground">{t('fiscal.yearName', { name: year.name })}</h4>
                  </div>
                  <StatusBadge status={year.isClosed ? 'closed' : 'open'} />
                </div>
                <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Calendar className="size-3.5" aria-hidden />
                  <span>{fmtDate(year.startDate)}</span>
                  <ChevronRight className="size-3" aria-hidden />
                  <span>{fmtDate(year.endDate)}</span>
                </p>
                {year.isClosed && year.closedAt && (
                  <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <CheckCircle2 className="size-3.5 text-success" aria-hidden />
                    {t('fiscal.closedAt', { date: formatDateTime(year.closedAt) })}
                  </p>
                )}
                {!year.isClosed && year.reopenDeadline && <OpenForCorrection year={year} />}
                {!year.isClosed && canClose && (
                  <Button variant="outline" size="sm" className="mt-4 w-full" onClick={() => setConfirmClose(year)}>
                    <Lock aria-hidden /> {t('fiscal.close')}
                  </Button>
                )}
                {year.isClosed && isSuperAdmin() && <ReopenAction year={year} onReopen={() => setConfirmReopen(year)} />}
              </li>
            ))}
          </ul>
        )}
      </SettingsCard>

      {/* GET /period-lock is behind the journal right; the form inside needs period.lock. */}
      {can('journal') && <PeriodLockCard />}

      {/* The checklist comes first; closing stays disabled while a blocking check fails. */}
      <FiscalYearCloseDialog year={confirmClose} onOpenChange={(o) => !o && setConfirmClose(null)} />

      <FiscalYearReopenDialog year={confirmReopen} onClose={() => setConfirmReopen(null)} />

      <Dialog open={isModalOpen} onOpenChange={(o) => !createMutation.isPending && setIsModalOpen(o)}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('fiscal.form.title')}</DialogTitle>
            <DialogDescription>{t('fiscal.form.description')}</DialogDescription>
          </DialogHeader>
          <form
            id="fiscal-year-form"
            noValidate
            className="space-y-4"
            onSubmit={(e) => { e.preventDefault(); handleCreate(); }}
          >
            <Field label={t('fiscal.form.name')} required error={errors.name} hint={t('fiscal.form.nameHint')}>
              {/* eslint-disable-next-line jsx-a11y/no-autofocus -- focus moves to the first field when the dialog/inline editor opens */}
              <Input value={form.name} onChange={setField('name')} placeholder="2027" autoFocus />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('fiscal.form.startDate')} required error={errors.startDate}>
                <DateInput value={form.startDate} onChange={setDay('startDate')} />
              </Field>
              <Field label={t('fiscal.form.endDate')} required error={errors.endDate}>
                <DateInput value={form.endDate} onChange={setDay('endDate')} />
              </Field>
            </div>
          </form>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={createMutation.isPending}>{t('fiscal.form.cancel')}</Button>
            </DialogClose>
            <Button type="submit" form="fiscal-year-form" loading={createMutation.isPending}>{t('fiscal.form.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
