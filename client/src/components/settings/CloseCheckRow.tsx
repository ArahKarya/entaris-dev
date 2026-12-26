/** One check of the year-close checklist or of the month check, with its open items. */
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle, XCircle } from 'lucide-react';
import { formatNumber, formatRupiah } from '@/lib/format';
import { canOpen } from '@/lib/routeAccess';
import { showDay } from '@/lib/periodLock';
import { cn } from '@/lib/utils';
import { closeCheckLink } from './closeCheckLink';
import { checkTitle } from './closeCheckTitle';

export interface CloseCheckItem {
  key: string;
  kind: string;
  label: string;
  date?: string;
  amount?: string;
  /** Stock items: the quantity instead of an amount. */
  quantity?: string;
  baselined?: boolean;
}

export interface CloseCheckResult {
  id: string;
  severity: 'block' | 'warn';
  status: 'ok' | 'fail';
  count: number;
  baselinedCount: number;
  items: CloseCheckItem[];
}

/** Items listed per failing check; the rest is summed up as "+N lainnya". */
const SHOWN_ITEMS = 5;

/**
 * Item labels are document numbers, except a system-account role, whose server label is an
 * Indonesian name: that one is shown in the user's language, with the server label as fallback.
 */
function itemLabel(t: TFunction<'settings'>, item: CloseCheckItem): string {
  if (item.kind !== 'SystemAccountRole') return item.label;
  return t(`fiscal.checklist.roles.${item.key}`, { defaultValue: item.label });
}

function ItemLabel({ item, onNavigate }: { item: CloseCheckItem; onNavigate: () => void }) {
  const { t } = useTranslation('settings');
  const href = closeCheckLink(item);
  if (!href || !canOpen(href)) return <span className="font-medium text-foreground break-all">{itemLabel(t, item)}</span>;
  return (
    <Link to={href} onClick={onNavigate} className="font-medium text-primary underline-offset-2 break-all hover:underline">
      {itemLabel(t, item)}
    </Link>
  );
}

interface CheckRowProps {
  check: CloseCheckResult;
  /** An item was followed to its own screen: the dialog closes. */
  onNavigate: () => void;
}

export function CheckRow({ check, onNavigate }: CheckRowProps) {
  const { t } = useTranslation('settings');
  const blocks = check.severity === 'block';
  const Icon = blocks ? XCircle : AlertTriangle;
  const counted = check.items.filter((i) => !i.baselined);
  const shown = counted.slice(0, SHOWN_ITEMS);
  const more = check.count - shown.length;

  return (
    <li
      className={cn('rounded-md border p-3', blocks ? 'border-danger-text/30 bg-danger-subtle' : 'border-warning-text/30 bg-warning-subtle')}
      data-testid={`close-check-${check.id}`}
    >
      <div className="flex items-start gap-2">
        <Icon className={cn('mt-0.5 size-4 shrink-0', blocks ? 'text-danger-text' : 'text-warning-text')} aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">
            {checkTitle(t, check.id)}{' '}
            <span className={cn('text-xs font-normal', blocks ? 'text-danger-text' : 'text-warning-text')}>
              ({blocks ? t('fiscal.checklist.blocking') : t('fiscal.checklist.warning')}, {check.count})
            </span>
          </p>
          <p className="text-xs text-muted-foreground">
            {t(`fiscal.checklist.checks.${check.id}.hint`, { defaultValue: '' })}
          </p>
          {shown.length > 0 && (
            <ul className="space-y-0.5 text-xs">
              {shown.map((item) => (
                <li key={item.key} className="flex flex-wrap gap-x-2">
                  <ItemLabel item={item} onNavigate={onNavigate} />
                  {item.date && <span className="num text-muted-foreground">{showDay(item.date, '')}</span>}
                  {item.quantity && <span className="num text-muted-foreground">{formatNumber(item.quantity, { maxDecimals: 3 })}</span>}
                  {item.amount && <span className="num text-muted-foreground">{formatRupiah(item.amount)}</span>}
                </li>
              ))}
            </ul>
          )}
          {more > 0 && <p className="text-xs text-muted-foreground">{t('fiscal.checklist.more', { count: more })}</p>}
          {check.baselinedCount > 0 && (
            <p className="text-xs text-muted-foreground">{t('fiscal.checklist.baselined', { count: check.baselinedCount })}</p>
          )}
        </div>
      </div>
    </li>
  );
}
