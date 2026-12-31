/* eslint-disable @typescript-eslint/no-explicit-any -- API payloads are untyped (same as the legacy drawer) */
/**
 * One editable row of the sales-invoice line table (SalesInvoiceModal).
 * Presentational: all state and calculations stay in the modal.
 */
import { Trash2, Truck } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatRupiah, LOCALE } from '@/lib/format';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { StockUnitField } from '@/components/shared';
import { PickerSelect, type PickerOption } from './PickerSelect';
import { OptionSelect } from './OptionSelect';
import { WarehouseSelect } from './WarehouseSelect';
import { BatchSelect } from '../overlays/BatchSelect';
import { numberInputClass } from './overlay-classes';
import { UNITS } from './invoice-units';
import { cardsBelowXl as cards } from './line-cards';
import { VatPctInput } from './VatPctInput';
import type { VatHint } from './sales-vat';

export interface InvoiceItem {
  id: string;
  itemName: string;
  itemType: 'product' | 'service';
  inventoryItemId: string;
  warehouseId: string; // sumber gudang stock-out (product only)
  serviceItemId: string;
  accountId: string;
  description: string;
  quantity: number;
  unit: string;
  rate: number;
  discount: number; // percent
  taxPct: number; // PPN % per item
  pphPct: number; // PPh % per item
  deliveryOrderItemId?: string | null;
  deliveryOrderNumber?: string;
  /** What is left to bill of the Surat Jalan line. */
  openQty?: number;
  /** Its Sales Order gave the goods at Rp 0. */
  freeOnOrder?: boolean;
  // Optional batch pick: the server locks COGS to the batch's unit cost instead of WAC.
  sourceMovementId?: string;
}

interface InvoiceLineRowProps {
  item: InvoiceItem;
  idx: number;
  items: InvoiceItem[];
  canRemove: boolean;
  lineAmount: number;
  /** A save was tried while this price is empty. */
  rateMissing?: boolean;
  /** Non PKP forms have no VAT column. */
  showVat: boolean;
  vatHint: VatHint | null;
  inventoryOptions: PickerOption[];
  serviceOptions: PickerOption[];
  updateItem: (idx: number, field: keyof InvoiceItem, value: any) => void;
  toggleItemType: (idx: number, type: 'product' | 'service') => void;
  selectInventoryItem: (idx: number, inventoryId: string) => void;
  selectServiceItem: (idx: number, serviceId: string) => void;
  removeItemAt: (idx: number) => void;
}

const bareInput = 'h-9 text-xs';

export function InvoiceLineRow({
  item,
  idx,
  items,
  canRemove,
  lineAmount,
  rateMissing = false,
  showVat,
  vatHint,
  inventoryOptions,
  serviceOptions,
  updateItem,
  toggleItemType,
  selectInventoryItem,
  selectServiceItem,
  removeItemAt,
}: InvoiceLineRowProps) {
  const { t } = useTranslation(['sales', 'delivery']);
  const n = idx + 1;
  const fromDO = !!item.deliveryOrderItemId;
  const restId = `inv-rest-${item.id}`;
  const overRest = item.openQty !== undefined && !(item.quantity > 0 && item.quantity <= item.openQty);
  return (
    <tr className={cn('border-b border-border last:border-0', cards.row, fromDO && 'bg-primary-subtle/30')}>
      <td className={cn('px-2 py-3 text-center text-xs font-medium text-muted-foreground', cards.number)}>{n}</td>
      <td data-label={t('salesInvoiceModal.columns.itemName')} className={cn('px-2 py-3', cards.cell, cards.item)}>
        {fromDO ? (
          <div className="space-y-1.5">
            <span className="inline-flex items-center gap-1 rounded-md bg-primary-subtle px-2 py-0.5 font-mono text-[11px] font-medium text-primary-subtle-foreground">
              <Truck size={11} aria-hidden /> {item.deliveryOrderNumber || 'DO'}
            </span>
            <div className="text-sm font-medium text-foreground">{item.itemName}</div>
            <Input
              aria-label={t('invoiceLineRow.descriptionAria', { n })}
              value={item.description}
              onChange={(e) => updateItem(idx, 'description', e.target.value)}
              placeholder={t('invoiceLineRow.descriptionPlaceholder')}
              className={bareInput}
              autoComplete="off"
            />
          </div>
        ) : (
          <div className="space-y-1.5">
            <div role="group" aria-label={t('invoiceLineRow.itemTypeAria', { n })} className="flex items-center gap-1">
              {(['product', 'service'] as const).map((type) => (
                <button
                  key={type}
                  type="button"
                  aria-pressed={item.itemType === type}
                  onClick={() => item.itemType !== type && toggleItemType(idx, type)}
                  className={cn(
                    'rounded-md px-2 py-0.5 text-xs font-medium transition-colors max-sm:min-h-11 max-sm:px-3',
                    item.itemType === type
                      ? type === 'product'
                        ? 'bg-success-subtle text-success-text'
                        : 'bg-info-subtle text-info-text'
                      : 'bg-muted text-muted-foreground hover:text-foreground',
                  )}
                >
                  {type === 'product' ? t('invoiceLineRow.product') : t('invoiceLineRow.service')}
                </button>
              ))}
            </div>

            {item.itemType === 'product' ? (
              <>
                <PickerSelect
                  aria-label={t('invoiceLineRow.productAria', { n })}
                  options={inventoryOptions}
                  value={item.inventoryItemId}
                  onChange={(v) => selectInventoryItem(idx, v)}
                  placeholder={t('invoiceLineRow.productPlaceholder')}
                />
                {!item.inventoryItemId && (
                  <Input
                    aria-label={t('invoiceLineRow.manualProductAria', { n })}
                    value={item.itemName}
                    onChange={(e) => updateItem(idx, 'itemName', e.target.value)}
                    placeholder={t('invoiceLineRow.manualProductPlaceholder')}
                    className={bareInput}
                    autoComplete="off"
                  />
                )}
                <WarehouseSelect
                  value={item.warehouseId}
                  onChange={(v) => updateItem(idx, 'warehouseId', v)}
                  label={t('invoiceLineRow.warehouseAria', { n })}
                />
                {/* Optional batch picker (hybrid FIFO/specific-id) */}
                {item.inventoryItemId && item.warehouseId && !fromDO && (
                  <div>
                    <p className="mb-0.5 text-xs text-muted-foreground">{t('invoiceLineRow.batchLabel')}</p>
                    <BatchSelect
                      label={t('invoiceLineRow.batchAria', { n })}
                      itemId={item.inventoryItemId}
                      warehouseId={item.warehouseId}
                      value={item.sourceMovementId ?? ''}
                      excludeIds={items
                        .filter((r, i) => i !== idx && r.inventoryItemId === item.inventoryItemId && r.warehouseId === item.warehouseId && r.sourceMovementId)
                        .map((r) => r.sourceMovementId as string)}
                      onChange={(id) => updateItem(idx, 'sourceMovementId', id as any)}
                    />
                  </div>
                )}
              </>
            ) : (
              <>
                <PickerSelect
                  aria-label={t('invoiceLineRow.serviceAria', { n })}
                  options={serviceOptions}
                  value={item.serviceItemId}
                  onChange={(v) => selectServiceItem(idx, v)}
                  placeholder={t('invoiceLineRow.servicePlaceholder')}
                />
                {!item.serviceItemId && (
                  <Input
                    aria-label={t('invoiceLineRow.manualServiceAria', { n })}
                    value={item.itemName}
                    onChange={(e) => updateItem(idx, 'itemName', e.target.value)}
                    placeholder={t('invoiceLineRow.manualServicePlaceholder')}
                    className={bareInput}
                    autoComplete="off"
                  />
                )}
              </>
            )}
          </div>
        )}
      </td>
      <td data-label={t('salesInvoiceModal.columns.qty')} className={cn('px-2 py-3', cards.cell)}>
        <NumberInput
          step="0.001"
          aria-label={t('invoiceLineRow.qtyAria', { n })}
          value={item.quantity}
          onChange={(e) => updateItem(idx, 'quantity', Number(e.target.value))}
          min={fromDO ? 0 : 1}
          aria-invalid={overRest || undefined}
          aria-describedby={item.openQty !== undefined ? restId : undefined}
          className={cn(numberInputClass, overRest && 'border-danger')}
        />
        {item.openQty !== undefined && (
          <p id={restId} className={cn('mt-1 text-right text-[11px]', overRest ? 'font-medium text-danger-text' : 'text-muted-foreground')}>
            {t('delivery:invoice.openQty', { qty: item.openQty.toLocaleString(LOCALE, { maximumFractionDigits: 3 }), unit: item.unit })}
          </p>
        )}
      </td>
      <td data-label={t('salesInvoiceModal.columns.unit')} className={cn('px-2 py-3', cards.cell)}>
        {fromDO ? (
          <span className="text-sm text-muted-foreground">{item.unit}</span>
        ) : (
          <StockUnitField
            aria-label={t('invoiceLineRow.unitAria', { n })}
            inventoryItemId={item.inventoryItemId}
            unit={item.unit}
            onChange={(v) => updateItem(idx, 'unit', v)}
          >
            <OptionSelect
              aria-label={t('invoiceLineRow.unitAria', { n })}
              value={item.unit}
              onChange={(v) => updateItem(idx, 'unit', v)}
              options={UNITS.map((u) => ({ value: u, label: u }))}
            />
          </StockUnitField>
        )}
      </td>
      <td data-label={t('salesInvoiceModal.columns.unitPrice')} className={cn('px-2 py-3', cards.cell)}>
        <NumberInput
          step="0.01"
          aria-label={t('invoiceLineRow.rateAria', { n })}
          value={item.rate || ''}
          onChange={(e) => updateItem(idx, 'rate', Number(e.target.value))}
          placeholder="0"
          aria-invalid={rateMissing || undefined}
          className={cn(numberInputClass, rateMissing && 'border-danger')}
        />
      </td>
      <td data-label={t('salesInvoiceModal.columns.discountPct')} className={cn('px-2 py-3', cards.cell)}>
        <NumberInput
          step="0.01"
          aria-label={t('invoiceLineRow.discountAria', { n })}
          value={item.discount || ''}
          onChange={(e) => updateItem(idx, 'discount', Math.min(100, Number(e.target.value)))}
          placeholder="0"
          min={0}
          max={100}
          className={numberInputClass}
        />
      </td>
      {showVat && (
        <td data-label={t('salesInvoiceModal.columns.vatPct')} className={cn('px-2 py-3', cards.cell)}>
          <VatPctInput label={t('invoiceLineRow.vatAria', { n })} value={item.taxPct} onChange={(pct) => updateItem(idx, 'taxPct', pct)} hint={vatHint} />
        </td>
      )}
      <td data-label={t('salesInvoiceModal.columns.pphPct')} className={cn('px-2 py-3', cards.cell)}>
        <NumberInput
          step="0.01"
          aria-label={t('invoiceLineRow.pphAria', { n })}
          value={item.pphPct || ''}
          onChange={(e) => updateItem(idx, 'pphPct', Math.max(0, Math.min(100, Number(e.target.value))))}
          placeholder="0"
          min={0}
          max={100}
          className={numberInputClass}
        />
      </td>
      <td data-label={t('salesInvoiceModal.columns.amount')} className={cn('px-2 py-3 text-right', cards.total)}>
        <span className="text-sm font-medium tabular-nums text-foreground">{formatRupiah(lineAmount)}</span>
      </td>
      <td className={cn('px-1 py-3 text-center', cards.remove)}>
        {(canRemove || fromDO) && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-danger-text max-sm:size-11"
            aria-label={t('invoiceLineRow.removeAria', { n })}
            onClick={() => removeItemAt(idx)}
          >
            <Trash2 aria-hidden />
          </Button>
        )}
      </td>
    </tr>
  );
}
