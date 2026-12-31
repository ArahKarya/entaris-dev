/**
 * What the month lock records by itself: revenue and PPN of deliveries without an Invoice, per month (GET
 * /period-lock/accruals), and the Surat Jalan that keep the lock from being set, with a link to each.
 */
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { formatRupiah } from '@/lib/format';
import { documentLink } from '@/lib/documentLink';
import { canOpen } from '@/lib/routeAccess';
import { refusalsOf, type AccrualPreview, type AccrualRefusal } from './lockAccruals';

/** Refusals shown; the rest is counted. */
const SHOWN = 10;

function Refusal({ refusal, onNavigate }: { refusal: AccrualRefusal; onNavigate: () => void }) {
  const { t } = useTranslation('settings');
  const href = refusal.deliveryOrderId && documentLink({ type: 'DeliveryOrder', id: refusal.deliveryOrderId, number: refusal.doNumber ?? '' });
  return (
    <li>
      {refusal.message}{' '}
      {href && canOpen(href) && <Link to={href} onClick={onNavigate} className="font-medium text-primary underline-offset-2 hover:underline">{t('fiscal.lock.accrual.open')}</Link>}
    </li>
  );
}

export function LockAccrualPreview({ preview, onNavigate }: { preview: AccrualPreview; onNavigate: () => void }) {
  const { t, i18n } = useTranslation('settings');
  const refusals = refusalsOf(preview);
  const accrued = preview.months.filter((m) => m.notes > 0);
  const monthName = (month: string) =>
    new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-01T00:00:00Z`));
  if (refusals.length === 0 && accrued.length === 0) return null;
  return (
    <div className="space-y-3 text-sm">
      {refusals.length > 0 && (
        <div role="alert" className="rounded-lg border border-danger/30 bg-danger-subtle p-3 text-danger-text">
          <p className="font-medium">{t('fiscal.lock.accrual.refused', { count: refusals.length })}</p>
          <ul className="mt-1 list-inside list-disc space-y-1 text-xs">
            {refusals.slice(0, SHOWN).map((r) => <Refusal key={r.message} refusal={r} onNavigate={onNavigate} />)}
          </ul>
          {refusals.length > SHOWN && <p className="mt-1 text-xs">{t('fiscal.lock.accrual.more', { count: refusals.length - SHOWN })}</p>}
        </div>
      )}
      {accrued.length > 0 && (
        <div className="rounded-lg border border-border bg-muted/40 p-3">
          <p className="font-medium text-foreground">{t('fiscal.lock.accrual.title')}</p>
          <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
            {accrued.map((m) => (
              <li key={m.month}>
                {t('fiscal.lock.accrual.month', { month: monthName(m.month), count: m.notes, net: formatRupiah(Number(m.net)), vat: formatRupiah(Number(m.vat)) })}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
