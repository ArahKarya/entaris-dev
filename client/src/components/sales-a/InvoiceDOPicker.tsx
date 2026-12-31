/**
 * "Dari Surat Jalan" toggle + pending delivery-order picker for the sales
 * invoice form. Picking a note bills what is left of it; the rows can then bill less.
 * State and selection logic stay in SalesInvoiceModal.
 */
import { ChevronRight, Truck } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import { formatDate, LOCALE } from '@/lib/format';
import { Checkbox } from '@/components/ui/checkbox';
import type { OrderBilling } from './sales-order-share';

export interface PendingDOItem {
  id: string;
  deliveryOrderId: string;
  /** null: a non-inventory line (a sack, freight). */
  inventoryItemId: string | null;
  warehouseId: string | null;
  itemName: string;
  quantity: number;
  /** What an invoice can still bill of the line. */
  openQty?: number;
  /** Price typed on a note without a Sales Order. */
  price?: number | string | null;
  priceDiscount?: number | string | null;
  priceTaxPct?: number | string | null;
  unit: string;
  description: string | null;
  inventoryItem?: { id: string; name: string; code: string; unit: string } | null;
  // Harga jual & diskon dari baris SO (DO digenerate dari SO).
  salesOrderItem?: { rate: number | string; discount: number | string; pphPct?: number | string | null; taxPct?: number | string | null; salesOrder?: { date: string } | null } | null;
  /** VAT rate to bill (sales-vat.ts notesWithVat). */
  billTaxPct?: number;
}

export interface PendingDO {
  id: string;
  doNumber: string;
  date: string;
  items: PendingDOItem[];
  /** Sales Order of the note: reference, PPN, header discount and charges for the invoice. */
  salesOrder?: OrderBilling | null;
}

const quantity = (value: number) => Number(value).toLocaleString(LOCALE, { maximumFractionDigits: 3 });

interface InvoiceDOPickerProps {
  fromDOMode: boolean;
  onToggleMode: (checked: boolean) => void;
  pendingDOs: PendingDO[] | undefined;
  selectedDOIds: string[];
  expandedDOIds: string[];
  onToggleSelect: (doId: string) => void;
  onToggleExpand: (doId: string) => void;
}

export function InvoiceDOPicker({
  fromDOMode,
  onToggleMode,
  pendingDOs,
  selectedDOIds,
  expandedDOIds,
  onToggleSelect,
  onToggleExpand,
}: InvoiceDOPickerProps) {
  const { t } = useTranslation(['sales', 'delivery']);
  return (
    <div className="border-b border-border px-6 pb-3 pt-5">
      <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-foreground max-sm:min-h-11">
        <Checkbox checked={fromDOMode} onCheckedChange={(checked) => onToggleMode(checked === true)} />
        <Truck size={14} className="text-primary" aria-hidden />
        <span className="font-medium">{t('invoiceDOPicker.fromDO')}</span>
        <span className="text-xs text-muted-foreground">{t('invoiceDOPicker.fromDOHint')}</span>
      </label>

      {fromDOMode && (
        <div className="mt-3 space-y-2">
          {(pendingDOs?.length ?? 0) === 0 ? (
            <p className="rounded-lg border border-border bg-muted/40 p-3 text-xs italic text-muted-foreground">
              {t('invoiceDOPicker.empty')}
            </p>
          ) : (
            <>
            <p className="text-xs text-muted-foreground">{t('invoiceDOPicker.restHint')}</p>
            {pendingDOs!.map((doc) => {
              const isSelected = selectedDOIds.includes(doc.id);
              const isExpanded = expandedDOIds.includes(doc.id);
              const detailId = `do-detail-${doc.id}`;
              return (
                <div
                  key={doc.id}
                  className={cn('rounded-lg border transition-colors', isSelected ? 'border-primary/40 bg-primary-subtle/40' : 'border-border bg-card')}
                >
                  <div className="flex items-center gap-3 px-3 py-2.5">
                    <Checkbox
                      aria-label={t('invoiceDOPicker.selectAria', { number: doc.doNumber })}
                      checked={isSelected}
                      onCheckedChange={() => onToggleSelect(doc.id)}
                    />
                    <Truck size={14} className="shrink-0 text-primary" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-medium text-foreground">{doc.doNumber}</span>
                        <span className="text-xs text-muted-foreground">{formatDate(doc.date)}</span>
                        <span className="text-xs text-muted-foreground">• {t('invoiceDOPicker.itemCount', { count: doc.items.length })}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      aria-controls={detailId}
                      onClick={() => onToggleExpand(doc.id)}
                      className="flex shrink-0 items-center gap-0.5 rounded px-1 text-xs text-muted-foreground hover:text-foreground max-sm:min-h-11"
                    >
                      <ChevronRight size={12} aria-hidden className={cn('transition-transform', isExpanded && 'rotate-90')} />
                      {isExpanded ? t('invoiceDOPicker.collapse') : t('invoiceDOPicker.expand')}
                    </button>
                  </div>
                  {isExpanded && (
                    <div id={detailId} className="border-t border-border bg-muted/30 px-3 py-2">
                      <ul className="space-y-1 text-xs text-muted-foreground">
                        {doc.items.map((it) => (
                          <li key={it.id} className="flex items-baseline gap-2">
                            <span aria-hidden>•</span>
                            <span className="flex-1">
                              {it.itemName}
                              {it.inventoryItem?.code && <span> · {it.inventoryItem.code}</span>}
                            </span>
                            <span className="tabular-nums text-foreground">
                              {quantity(it.quantity)} {it.unit}
                              {it.openQty !== undefined && Number(it.openQty) < Number(it.quantity) && (
                                <span className="text-muted-foreground"> · {t('delivery:invoice.openQty', { qty: quantity(it.openQty), unit: it.unit })}</span>
                              )}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              );
            })}
            </>
          )}
        </div>
      )}
    </div>
  );
}
