/** The question before a stock count is posted: how many lines go up or down, and each difference. */
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared';
import { useSettled } from '@/hooks/useSettled';
import { cn } from '@/lib/utils';
import { countDifferences, qty, summarizeCounts, type SystemStockRow } from './opnameCount';
import { aboveLimit, type OpnameLimits } from './opnameLimit';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: SystemStockRow[];
  counts: Record<string, string>;
  limits?: OpnameLimits;
  /** The poster may not post a count: it is sent for approval. */
  waits?: boolean;
  onConfirm: () => Promise<unknown> | void;
}

export function OpnamePostDialog({ open, onOpenChange, rows, counts, limits, waits = false, onConfirm }: Props) {
  const { t } = useTranslation('inventory');
  const { t: tc } = useTranslation('stockCount');
  const settled = useSettled(open);
  const { counted, surplus, deficit } = summarizeCounts(rows, counts);
  const differences = open ? countDifferences(rows, counts) : [];

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={waits ? tc('post.waitsTitle') : t('opnamePostDialog.title')}
      description={waits ? tc('post.waits') : t('opnamePostDialog.description')}
      confirmLabel={waits ? tc('post.submit') : t('opnamePostDialog.confirm')}
      cancelLabel={t('opnamePostDialog.cancel')}
      confirmDisabled={!settled}
      onConfirm={onConfirm}
    >
      <div className="min-w-0 space-y-2 text-sm">
        <p className="font-medium text-foreground">
          {t('opnamePostDialog.summary', { count: counted, surplus, deficit, equal: counted - surplus - deficit })}
        </p>
        {differences.length > 0 && (
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls
          <div role="region" aria-label={t('opnamePostDialog.listLabel')} tabIndex={0} className="max-h-60 overflow-y-auto rounded-md border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <ul className="divide-y divide-border">
              {differences.map((d) => ({ ...d, above: limits ? aboveLimit(d.difference, limits.byItem[d.itemId]) : 0 })).map((d) => (
                <li key={d.itemId} className={cn('flex items-start justify-between gap-3 px-3 py-2', d.large && 'bg-warning-subtle')}>
                  <div className="min-w-0">
                    <p className="break-words font-medium text-foreground">{d.name}</p>
                    <p className="num text-xs text-muted-foreground">{qty(d.systemStock)} → {qty(d.actualStock)} {d.unit}</p>
                    {d.above > 0 && <p className="text-xs text-warning-text">{tc('post.above', { above: qty(d.above), unit: d.unit })}</p>}
                    {d.large && <p className="text-xs font-medium text-warning-text">{t('opnamePostDialog.large')}</p>}
                  </div>
                  <p className={cn('num shrink-0 font-semibold', d.difference > 0 ? 'text-success-text' : 'text-danger-text')}>
                    {d.difference > 0 ? '+' : ''}{qty(d.difference)} {d.unit}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}
