/** In the Surat Jalan drawer: value of the unbilled rest, its month-end accruals, and closings with their history. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { formatDate, formatRupiah, LOCALE } from '@/lib/format';
import { restText, type DeliveryRest, type RestClosure, type RestItem } from './deliveryRest';
import { ReopenRestDialog } from './RestDialogs';

interface DeliveryRestPanelProps {
  noteId: string;
  rest: DeliveryRest;
  items: readonly RestItem[];
  /** Omitted when the user may not change the note, or a request waits for approval. */
  canChange: boolean;
}

const HEADING = 'text-xs font-semibold uppercase tracking-wide text-muted-foreground';

export function DeliveryRestPanel({ noteId, rest, items, canChange }: DeliveryRestPanelProps) {
  const { t, i18n } = useTranslation('delivery');
  const [reopening, setReopening] = useState<RestClosure | null>(null);
  if (rest.lines.length === 0 && rest.closures.length === 0 && rest.accruals.length === 0) return null;
  const problem = rest.lines.find((l) => l.problem)?.problem;
  const monthName = (month: string) =>
    new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-01T00:00:00Z`));

  return (
    <section aria-label={t('rest.title')} className="space-y-4 border-b border-border px-6 py-4 text-sm">
      {rest.lines.length > 0 && (
        <div className="space-y-1">
          <h3 className={HEADING}>{t('rest.title')}</h3>
          <p className="text-foreground">{restText(rest.lines.map((l) => ({ ...l, quantity: l.open })), items, LOCALE)}</p>
          {problem
            ? <p className="text-xs text-warning-text">{t(`rest.problems.${problem}`)}</p>
            : <p className="text-xs tabular-nums text-muted-foreground">{t('rest.value', { net: formatRupiah(Number(rest.net)), vat: formatRupiah(Number(rest.vat)) })}</p>}
        </div>
      )}
      {rest.accruals.length > 0 && (
        <div className="space-y-1">
          <h3 className={HEADING}>{t('rest.accruals')}</h3>
          <ul className="space-y-1 text-xs">
            {rest.accruals.map((a) => (
              <li key={a.accrualNumber} className="flex flex-wrap justify-between gap-x-3">
                <span className="text-foreground">{monthName(a.month)} <span className="font-mono text-muted-foreground">{a.accrualNumber}</span></span>
                <span className="tabular-nums text-muted-foreground">{t('rest.value', { net: formatRupiah(Number(a.net)), vat: formatRupiah(Number(a.vat)) })}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {rest.closures.length > 0 && (
        <div className="space-y-2">
          <h3 className={HEADING}>{t('rest.closures')}</h3>
          <ul className="space-y-2">
            {rest.closures.map((c) => (
              <li key={c.id} className="flex items-start justify-between gap-2 rounded-lg border border-border p-3">
                <div className="min-w-0 text-xs text-muted-foreground">
                  <p className="text-sm font-medium text-foreground">{t(`rest.kinds.${c.kind}`)}: {restText(c.lines, items, LOCALE)}</p>
                  <p>{[formatDate(c.closedDay), c.closedByName, c.reason].filter(Boolean).join(' · ')}</p>
                  {Number(c.vat) > 0 && <p>{t('rest.vatKept', { vat: formatRupiah(Number(c.vat)) })}</p>}
                  {c.reopenedDay && <p>{t('rest.reopened', { date: formatDate(c.reopenedDay) })} {[c.reopenedByName, c.reopenReason].filter(Boolean).join(' · ')}</p>}
                </div>
                {!c.reopenedDay && canChange && (
                  <Button variant="outline" size="sm" className="shrink-0 max-sm:h-11" onClick={() => setReopening(c)}>{t('rest.reopen.action')}</Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {reopening && <ReopenRestDialog noteId={noteId} closure={reopening} items={items} onClose={() => setReopening(null)} />}
    </section>
  );
}
