/** The lines of the source document with the quantity that comes back and whether it goes into stock. */
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { NumberInput } from '@/components/ui/number-input';
import { TableRegion } from '@/components/sales-a/overlay-parts';
import { numberInputClass } from '@/components/sales-a/overlay-classes';
import { isAboveRemaining, type ReturnableLine, type ReturnLineState } from './returnLines';

/** On a phone each line is a card and a cell carries its own label. */
const phoneCell = 'max-sm:block max-sm:p-0 max-sm:text-left max-sm:before:mb-1 max-sm:before:block max-sm:before:text-xs max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]';

interface ReturnLinesTableProps {
  label: string;
  /** Heading of the quantity on the document: sold, or delivered. */
  soldLabel: string;
  lines: readonly ReturnableLine[];
  values: Readonly<Record<string, ReturnLineState>>;
  loading: boolean;
  onChange: (id: string, patch: Partial<ReturnLineState>) => void;
}

export function ReturnLinesTable({ label, soldLabel, lines, values, loading, onChange }: ReturnLinesTableProps) {
  const { t } = useTranslation('sales');
  return (
    <TableRegion label={label}>
      <table className="w-full text-sm max-sm:block">
        <thead className="bg-muted/50 text-left max-sm:hidden">
          <tr>
            <th scope="col" className="px-3 py-2">{t('salesReturnModal.table.item')}</th>
            <th scope="col" className="px-3 py-2 text-right">{soldLabel}</th>
            <th scope="col" className="px-3 py-2 text-right">{t('salesReturnModal.table.remaining')}</th>
            <th scope="col" className="px-3 py-2 text-right">{t('salesReturnModal.table.returnQty')}</th>
            <th scope="col" className="px-3 py-2 text-center">{t('salesReturnModal.table.restock')}</th>
          </tr>
        </thead>
        <tbody className="max-sm:block">
          {loading && (
            <tr><td colSpan={5} className="px-3 py-4 text-center text-muted-foreground">{t('salesReturnModal.loading')}</td></tr>
          )}
          {lines.map((ln) => {
            const st = values[ln.id];
            const invalid = isAboveRemaining(ln, st);
            const disabled = ln.remaining <= 0;
            const errId = `ret-err-${ln.id}`;
            return (
              <tr key={ln.id} className="grid-cols-2 gap-3 border-t border-border max-sm:grid max-sm:p-3">
                <td className="px-3 py-2 max-sm:col-span-full max-sm:p-0">
                  <div className="font-medium">{ln.itemName}</div>
                  {ln.detail && <div className="text-xs text-muted-foreground">{ln.detail}</div>}
                </td>
                <td data-label={soldLabel} className={`px-3 py-2 text-right tabular-nums ${phoneCell}`}>{ln.quantity} {ln.unit}</td>
                <td data-label={t('salesReturnModal.table.remaining')} className={`px-3 py-2 text-right tabular-nums ${phoneCell}`}>{ln.remaining} {ln.unit}</td>
                <td data-label={t('salesReturnModal.table.returnQty')} className={`px-3 py-2 text-right ${phoneCell}`}>
                  <NumberInput
                    min={0} max={ln.remaining} step="any" disabled={disabled}
                    aria-label={t('salesReturnModal.table.returnQtyFor', { name: ln.itemName })}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? errId : undefined}
                    className={`${numberInputClass} ml-auto w-28 max-sm:ml-0 max-sm:w-full ${invalid ? 'border-danger' : ''}`}
                    value={st?.qty ?? ''}
                    onChange={(e) => onChange(ln.id, { qty: e.target.value })}
                  />
                  {invalid && (
                    <p id={errId} role="alert" className="mt-1 text-xs font-medium text-danger-text">
                      {t('salesReturnModal.table.max', { qty: ln.remaining, unit: ln.unit })}
                    </p>
                  )}
                </td>
                <td data-label={t('salesReturnModal.table.restock')} className={`px-3 py-2 text-center ${phoneCell}`}>
                  {ln.isInventory ? (
                    <Checkbox
                      aria-label={t('salesReturnModal.table.restockFor', { name: ln.itemName })}
                      checked={st?.restock !== false}
                      onCheckedChange={(checked) => onChange(ln.id, { restock: checked === true })}
                    />
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableRegion>
  );
}
