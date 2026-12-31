/**
 * Asks before the period lock moves forward, and shows what is still open in the months it closes (GET
 * /fiscal-years/month-check). That informs only: the lock can be set whatever it says, also when it cannot be
 * loaded. Only a Surat Jalan the lock cannot accrue blocks it (LockAccrualPreview).
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { showDay } from '@/lib/periodLock';
import { ConfirmDialog, LoadingState } from '@/components/shared';
import { CheckRow, type CloseCheckResult } from './CloseCheckRow';
import { LockAccrualPreview } from './LockAccrualPreview';
import { refusalsOf, TOLD_BY_PREVIEW, useAccrualPreview } from './lockAccruals';
import { monthsToLock, untouchedDays } from './monthsToLock';

interface MonthCheck {
  month: string;
  startDay: string;
  clean: boolean;
  fiscalYear: { startDay: string };
  checks: CloseCheckResult[];
}

/** Months are checked one at a time, newest first; the first answer tells where the fiscal year begins. */
async function loadMonths(current: string | null, target: string): Promise<MonthCheck[]> {
  const load = async (month: string) => (await api.get<MonthCheck>('/fiscal-years/month-check', { params: { month } })).data;
  const newest = await load(target.slice(0, 7));
  const earlier = monthsToLock(current, target, newest.fiscalYear.startDay).slice(1);
  const rest: MonthCheck[] = [];
  for (const month of earlier) rest.push(await load(month));
  return [newest, ...rest];
}

/** The check covers whole months; a lock inside a month leaves some of the listed items alone. */
function UntouchedNote({ month, current, target }: { month: string; current: string | null; target: string }) {
  const { t } = useTranslation('settings');
  const { openAfter, lockedUpTo } = untouchedDays(month, current, target);
  if (!openAfter && !lockedUpTo) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {t('fiscal.lock.confirm.wholeMonth')}
      {openAfter && ` ${t('fiscal.lock.confirm.openAfter', { date: showDay(openAfter, '') })}`}
      {lockedUpTo && ` ${t('fiscal.lock.confirm.lockedUpTo', { date: showDay(lockedUpTo, '') })}`}
    </p>
  );
}

interface LockConfirmDialogProps {
  current: string | null;
  /** The new lock day; null keeps the dialog shut. */
  target: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<unknown>;
}

export function LockConfirmDialog({ current, target, onOpenChange, onConfirm }: LockConfirmDialogProps) {
  const { t, i18n } = useTranslation('settings');
  const query = useQuery({
    queryKey: ['fiscal-years', 'lock-check', current, target],
    queryFn: () => loadMonths(current, target as string),
    enabled: target !== null,
    staleTime: 0,
    retry: false,
  });
  const accrual = useAccrualPreview(target);
  const failing = (m: MonthCheck) => m.checks.filter((c) => c.status === 'fail' && !TOLD_BY_PREVIEW.has(c.id));
  const open = (query.data ?? []).filter((m) => failing(m).length > 0);
  const monthName = (day: string) =>
    new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={onOpenChange}
      title={t('fiscal.lock.confirm.title', { date: showDay(target, '') })}
      description={t('fiscal.lock.confirm.description')}
      confirmLabel={t('fiscal.lock.confirm.action')}
      confirmDisabled={accrual.isLoading || refusalsOf(accrual.data).length > 0}
      onConfirm={onConfirm}
    >
      {accrual.data && <LockAccrualPreview preview={accrual.data} onNavigate={() => onOpenChange(false)} />}
      {accrual.isError && <p className="text-sm text-warning-text" role="status">{t('fiscal.lock.accrual.loadFailed')}</p>}
      {query.isLoading ? (
        <LoadingState label={t('fiscal.lock.confirm.loading')} />
      ) : query.isError ? (
        <p className="text-sm text-warning-text" role="alert">{t('fiscal.lock.confirm.loadFailed')}</p>
      ) : open.length === 0 ? (
        <p className="text-sm text-success-text" role="status">{t('fiscal.lock.confirm.clean')}</p>
      ) : (
        <div className="max-h-[50vh] space-y-3 overflow-y-auto">
          <p className="text-sm font-medium text-foreground" role="status">{t('fiscal.lock.confirm.open')}</p>
          {open.map((m) => (
            <section key={m.month} aria-label={monthName(m.startDay)} className="space-y-2">
              <h4 className="text-sm font-semibold text-foreground">{monthName(m.startDay)}</h4>
              {target && <UntouchedNote month={m.month} current={current} target={target} />}
              <ul className="space-y-2">
                {failing(m).map((check) => (
                  <CheckRow key={check.id} check={check} onNavigate={() => onOpenChange(false)} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </ConfirmDialog>
  );
}
