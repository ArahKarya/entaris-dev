/**
 * Item lines of the purchase order form: one row per line on a wide screen, one card per line below that, so
 * the item stays in view while its quantity and price are typed. State and checks stay in PurchaseOrderModal.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { StockUnitField } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { OptionPicker } from '@/components/purchase-cash/OptionPicker';
import { formatRupiah } from '@/lib/format';
import { itemsForLine } from '@/lib/inventoryItemLists';
import { cn } from '@/lib/utils';
import { asksTreatment, type PurchaseVat, type VatTreatment } from './purchase-vat';
import { VatTreatmentPicker } from './VatTreatmentPicker';

const UNITS = ['Kg', 'Ton', 'Sak', 'Liter', 'Pcs', 'Box', 'Unit', 'Set', 'Meter'];

export interface POItem {
  id: string;
  inventoryItemId: string;
  itemName: string;
  quantity: number;
  unit: string;
  estimatedRate: number;
  discount: number;
  taxPct: number;
  vatTreatment: VatTreatment | null;
  description: string;
}

export interface PoItemOption {
  value: string;
  label: string;
  isActive: boolean;
  meta: { unit: string; name: string; vatStatus?: string | null };
}

interface PoLinesEditorProps {
  items: readonly POItem[];
  /** Amount per line (computePoTotals). */
  amounts: ReadonlyArray<{ amount: number; taxAmount: number } | undefined>;
  vat: PurchaseVat;
  itemOptions: PoItemOption[];
  /** The stock items as loaded, for the unit of a line. */
  stockItems: React.ComponentProps<typeof StockUnitField>['stockItems'];
  /** Error per line id, and one for the list as a whole. */
  lineErrors?: Record<string, string>;
  error?: string;
  onUpdate: (index: number, patch: Partial<POItem>) => void;
  onPickItem: (index: number, inventoryItemId: string) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
}

const ROW = 'xl:grid-cols-[1.25rem_minmax(0,1fr)_minmax(0,1.1fr)_6.5rem_5.5rem_8rem_4.5rem_4.5rem_8rem_2.25rem]';
const numCls = 'num h-10 text-right md:h-9';

/** A field with its name above it; on a wide screen the column heading names it. */
function Cell({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1', className)}>
      <span aria-hidden className="text-xs font-medium text-muted-foreground xl:hidden">{label}</span>
      {children}
    </div>
  );
}

function ColumnHeadings() {
  const { t } = useTranslation('purchasing');
  const headings: Array<[string, string]> = [
    [t('poForm.columns.inventoryItem'), 'text-left'],
    [t('poForm.columns.nameDescription'), 'text-left'],
    [t('poForm.columns.qty'), 'text-right'],
    [t('poForm.columns.unit'), 'text-left'],
    [t('poForm.columns.price'), 'text-right'],
    [t('poForm.columns.discountPct'), 'text-right'],
    [t('poForm.columns.vatPct'), 'text-right'],
    [t('poForm.columns.amount'), 'text-right'],
  ];
  return (
    <div aria-hidden className={cn('hidden gap-2 border-b border-border bg-muted px-3 py-2 text-xs font-semibold uppercase text-muted-foreground xl:grid', ROW)}>
      <span>#</span>
      {headings.map(([label, align]) => <span key={label} className={align}>{label}</span>)}
    </div>
  );
}

export function PoLinesEditor({ items, amounts, vat, itemOptions, stockItems, lineErrors, error, onUpdate, onPickItem, onAdd, onRemove }: PoLinesEditorProps) {
  const { t } = useTranslation('purchasing');
  const { t: tv } = useTranslation('vat');
  return (
    <section aria-labelledby="po-items-title" className="overflow-hidden rounded-xl border border-border">
      <h3 id="po-items-title" className="bg-muted px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t('poForm.itemsTitle', { count: items.length })}
      </h3>
      <ColumnHeadings />
      <ul aria-label={t('poForm.itemsTable')} className="divide-y divide-border">
        {items.map((it, idx) => {
          const n = idx + 1;
          const lineErr = lineErrors?.[it.id];
          const amount = amounts[idx]?.amount ?? 0;
          return (
            <li key={it.id} className={cn('space-y-2 p-3 xl:py-2', lineErr && 'bg-danger-subtle')}>
              <div className={cn('grid grid-cols-2 gap-x-2 gap-y-3 sm:grid-cols-6 xl:items-start', ROW)}>
                <span className="order-1 self-center text-xs xl:self-start font-medium text-muted-foreground sm:col-span-5 xl:order-none xl:col-span-1 xl:pt-2.5">
                  <span className="xl:hidden">#</span>{n}
                </span>
                <Cell label={t('poForm.columns.inventoryItem')} className="order-3 col-span-2 sm:col-span-3 xl:order-none xl:col-span-1">
                  <OptionPicker
                    aria-label={t('poForm.row.inventoryItem', { n })}
                    options={itemsForLine(itemOptions, it.inventoryItemId)}
                    value={it.inventoryItemId}
                    onChange={(v) => onPickItem(idx, v)}
                    placeholder={t('poForm.itemPlaceholder')}
                  />
                </Cell>
                <Cell label={t('poForm.columns.nameDescription')} className="order-3 col-span-2 sm:col-span-3 xl:order-none xl:col-span-1">
                  <Input type="text" aria-label={t('poForm.row.itemName', { n })} aria-invalid={lineErr ? true : undefined} title={it.itemName || undefined} value={it.itemName} onChange={(e) => onUpdate(idx, { itemName: e.target.value })} placeholder={t('poForm.itemNamePlaceholder')} />
                  <Input type="text" aria-label={t('poForm.row.description', { n })} title={it.description || undefined} value={it.description} onChange={(e) => onUpdate(idx, { description: e.target.value })} className="text-xs" placeholder={t('poForm.descriptionPlaceholder')} />
                </Cell>
                <Cell label={t('poForm.columns.qty')} className="order-3 xl:order-none">
                  <NumberInput aria-label={t('poForm.row.qty', { n })} step="0.001" min={0} value={it.quantity || ''} onChange={(e) => onUpdate(idx, { quantity: Number(e.target.value) })} className={numCls} />
                </Cell>
                <Cell label={t('poForm.columns.unit')} className="order-3 xl:order-none">
                  <StockUnitField
                    aria-label={t('poForm.row.unit', { n })}
                    inventoryItemId={it.inventoryItemId}
                    stockItems={stockItems}
                    unit={it.unit}
                    onChange={(v) => onUpdate(idx, { unit: v })}
                  >
                    <OptionPicker
                      aria-label={t('poForm.row.unit', { n })}
                      options={UNITS.map((u) => ({ value: u, label: u }))}
                      searchable={false}
                      value={it.unit}
                      onChange={(v) => onUpdate(idx, { unit: v })}
                    />
                  </StockUnitField>
                </Cell>
                <Cell label={t('poForm.columns.price')} className="order-3 col-span-2 xl:order-none xl:col-span-1">
                  <NumberInput aria-label={t('poForm.row.price', { n })} step="0.01" min={0} value={it.estimatedRate || ''} onChange={(e) => onUpdate(idx, { estimatedRate: Number(e.target.value) })} className={numCls} />
                </Cell>
                <Cell label={t('poForm.columns.discountPct')} className="order-3 xl:order-none">
                  <NumberInput aria-label={t('poForm.row.discountPct', { n })} step="0.01" min={0} max={100} value={it.discount || ''} onChange={(e) => onUpdate(idx, { discount: Number(e.target.value) })} className={numCls} placeholder="0" />
                </Cell>
                <Cell label={t('poForm.columns.vatPct')} className="order-3 xl:order-none">
                  <NumberInput aria-label={t('poForm.row.vatPct', { n })} step="0.01" min={0} max={100} value={it.taxPct || ''} onChange={(e) => onUpdate(idx, { taxPct: Number(e.target.value) })} className={numCls} placeholder="0" />
                </Cell>
                <p className="order-4 col-span-2 flex items-baseline justify-between gap-2 text-sm sm:col-span-6 xl:order-none xl:col-span-1 xl:block xl:pt-2.5 xl:text-right xl:text-xs">
                  <span className="text-xs font-medium text-muted-foreground xl:hidden">{t('poForm.columns.amount')}</span>
                  <span className="num whitespace-nowrap font-medium text-foreground">{amount > 0 ? formatRupiah(amount) : '—'}</span>
                </p>
                <Button type="button" variant="ghost" size="icon-touch" className="order-2 justify-self-end text-muted-foreground hover:text-danger-text md:size-9 xl:order-none" onClick={() => onRemove(idx)} disabled={items.length === 1} aria-label={t('poForm.row.remove', { n })}>
                  <Trash2 aria-hidden />
                </Button>
              </div>
              {asksTreatment(vat.regime, amounts[idx]?.taxAmount ?? 0) && (
                <div className="flex flex-col gap-1 xl:ml-auto xl:w-96">
                  <span aria-hidden className="text-xs font-medium text-muted-foreground">{tv('purchase.label')}</span>
                  <VatTreatmentPicker line={n} value={it.vatTreatment} onChange={(v) => onUpdate(idx, { vatTreatment: v })} sharedPct={vat.sharedPct} />
                </div>
              )}
              {lineErr && <p role="alert" className="text-xs font-medium text-danger-text">{t('poForm.row.error', { n, message: lineErr })}</p>}
            </li>
          );
        })}
      </ul>
      <div className="border-t border-border px-3 py-2">
        <Button type="button" variant="ghost" size="sm" className="h-11 sm:h-8" onClick={onAdd}>
          <Plus aria-hidden /> {t('poForm.addRow')}
        </Button>
      </div>
      {error && <p className="px-4 pb-2 text-xs font-medium text-danger-text" role="alert">{error}</p>}
    </section>
  );
}
