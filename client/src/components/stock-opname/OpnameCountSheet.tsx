/**
 * The count sheet: summary, item search and one row per item. Used in the warehouse from a phone, so
 * below `sm` code, unit, system stock and difference move under the name and the input, and the input
 * never scrolls out of view.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { StatCard } from '@/components/shared';
import { Input } from '@/components/ui/input';
import { NumberInput, type UnreadableNumber } from '@/components/ui/number-input';
import { useHeldRows, type UnreadableRows } from '@/hooks/useUnreadableRows';
import { formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { parseCount, qty, summarizeCounts, type SystemStockRow } from './opnameCount';

interface Props {
  rows: SystemStockRow[];
  counts: Record<string, string>;
  onChange: (itemId: string, value: string) => void;
  /** Counts that cannot be read, kept by the form (useUnreadableRows). Their rows are never hidden. */
  unreadable: UnreadableRows;
  onUnreadable: (itemId: string, number: UnreadableNumber | null) => void;
  /** Marked rows need the user's attention. */
  isMarked: (itemId: string) => boolean;
  /** Under the name of the item. */
  note?: (row: SystemStockRow) => ReactNode;
  readOnly?: boolean;
  /** Only these rows, when set. */
  only?: ReadonlySet<string> | null;
}

export function OpnameCountSheet({ rows, counts, onChange, unreadable, onUnreadable, isMarked, note, readOnly = false, only }: Props) {
  const { t } = useTranslation('inventory');
  const [search, setSearch] = useState('');
  const summary = useMemo(() => summarizeCounts(rows, counts), [rows, counts]);

  const held = useHeldRows(unreadable, `${only ? 'only' : 'all'} ${search}`);
  const shown = useMemo(() => {
    const s = search.toLowerCase();
    return rows.filter((r) => held.has(r.itemId)
      || ((!only || only.has(r.itemId)) && (!s || r.name.toLowerCase().includes(s) || r.code.toLowerCase().includes(s))));
  }, [rows, search, only, held]);

  return (
    <>
      <section aria-label={t('stockOpnameCountForm.summary.label')} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard label={t('stockOpnameCountForm.summary.counted')} value={formatNumber(summary.counted)} />
        <StatCard label={t('stockOpnameCountForm.summary.surplus')} value={formatNumber(summary.surplus)} />
        <StatCard label={t('stockOpnameCountForm.summary.deficit')} value={formatNumber(summary.deficit)} />
      </section>

      <div className="relative">
        <label htmlFor="opname-item-search" className="sr-only">
          {t('stockOpnameCountForm.search.label')}
        </label>
        <Search
          className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          id="opname-item-search"
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-9"
          placeholder={t('stockOpnameCountForm.search.placeholder')}
        />
      </div>

      <div
        className="overflow-x-auto rounded-lg border border-border bg-card"
        role="region"
        aria-label={t('stockOpnameCountForm.table.label')}
        // Focusable so keyboard users can scroll the wide count table.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
      >
        <table className="w-full text-sm sm:min-w-[40rem]">
          <thead className="border-b border-border bg-muted/50 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="hidden px-3 py-2 sm:table-cell">{t('stockOpnameCountForm.table.code')}</th>
              <th scope="col" className="px-3 py-2">{t('stockOpnameCountForm.table.name')}</th>
              <th scope="col" className="hidden px-3 py-2 sm:table-cell">{t('stockOpnameCountForm.table.unit')}</th>
              <th scope="col" className="hidden px-3 py-2 text-right sm:table-cell">{t('stockOpnameCountForm.table.systemStock')}</th>
              <th scope="col" className="w-32 px-3 py-2 text-right sm:w-36">{t('stockOpnameCountForm.table.actualStock')}</th>
              <th scope="col" className="hidden px-3 py-2 text-right sm:table-cell">{t('stockOpnameCountForm.table.difference')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {shown.map((row) => {
              const actual = parseCount(counts[row.itemId]);
              const diff = actual === null ? 0 : actual - row.systemStock;
              const diffText = (diff > 0 ? '+' : '') + qty(diff);
              const diffTone = cn(diff > 0 && 'text-success-text', diff < 0 && 'text-danger-text');
              const marked = isMarked(row.itemId);

              return (
                <tr
                  key={row.itemId}
                  className={cn(
                    diff > 0 && 'bg-success-subtle/40',
                    diff < 0 && 'bg-danger-subtle/40',
                    marked && 'bg-warning-subtle/60',
                  )}
                >
                  <td className="num hidden px-3 py-2 font-mono text-xs sm:table-cell">{row.code}</td>
                  <td className="break-words px-3 py-2 text-foreground">
                    {row.name}
                    <p className="num text-xs text-muted-foreground sm:hidden">
                      {t('stockOpnameCountForm.table.mobileLine', { code: row.code, stock: qty(row.systemStock), unit: row.unit })}
                    </p>
                    {note?.(row)}
                  </td>
                  <td className="hidden px-3 py-2 text-muted-foreground sm:table-cell">{row.unit}</td>
                  <td className="num hidden px-3 py-2 text-right sm:table-cell">{qty(row.systemStock)}</td>
                  <td className="px-3 py-2 text-right align-top sm:align-middle">
                    {readOnly ? (
                      <span className="num">{actual === null ? '—' : qty(actual)}</span>
                    ) : (
                      <NumberInput
                        step="any"
                        min="0"
                        inputMode="decimal"
                        className={cn('num text-right', marked && 'border-warning')}
                        aria-label={t('stockOpnameCountForm.table.actualStockAria', { name: row.name })}
                        placeholder={qty(row.systemStock)}
                        value={counts[row.itemId] ?? ''}
                        onChange={(e) => onChange(row.itemId, e.target.value)}
                        unreadable={unreadable[row.itemId]}
                        onUnreadable={(number) => onUnreadable(row.itemId, number)}
                      />
                    )}
                    {diff !== 0 && (
                      <p className={cn('num mt-1 text-xs font-semibold sm:hidden', diffTone)}>
                        {t('stockOpnameCountForm.table.mobileDifference', { value: diffText })}
                      </p>
                    )}
                  </td>
                  <td className={cn('num hidden px-3 py-2 text-right font-semibold sm:table-cell', diffTone)}>
                    {diff !== 0 ? diffText : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
