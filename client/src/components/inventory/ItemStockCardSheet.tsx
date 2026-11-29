/**
 * Valued stock card of one item (GET /inventory/items/:id/stock-card, E3-R15): the movements of a
 * date range with the quantity and book value after each, opening and closing as of the range ends.
 * Per warehouse the card moves that warehouse's quantity only: value is kept per item, so there is
 * no value balance. Before the item's value-ledger opening value the server sends no value.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { WarehouseFilter } from './filters';
import { formatQty, movementTypeLabel, referenceTypeLabel } from './inventory-rows';
import { defaultStockCardRange, type StockCardResponse } from './stock-card';

interface ItemStockCardSheetProps {
  item: { id: string; code: string; name: string; unit: string } | null;
  onClose: () => void;
}

const errorMessage = (e: unknown, fallback: string) =>
  (e as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;

const money = (v: number | null) => (v === null ? '—' : formatRupiah(v, { symbol: false }));
const signedQty = (v: number) => (v > 0 ? `+${formatQty(v)}` : v < 0 ? `−${formatQty(-v)}` : '—');

export function ItemStockCardSheet({ item, onClose }: ItemStockCardSheetProps) {
  const { t } = useTranslation('inventory');
  const [range, setRange] = useState(defaultStockCardRange);
  const [warehouseId, setWarehouseId] = useState('');

  const query = useQuery({
    queryKey: ['inventory', 'stock-card', item?.id, range.from, range.to, warehouseId],
    queryFn: async () =>
      (await api.get(`/inventory/items/${item!.id}/stock-card`, {
        params: { from: range.from, to: range.to, ...(warehouseId ? { warehouseId } : {}) },
      })).data as StockCardResponse,
    enabled: !!item && !!range.from && !!range.to,
  });
  const card = query.data;

  return (
    <Sheet open={item !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="lg">
        {item && (
          <>
            <SheetHeader>
              <SheetTitle>{t('stockCardSheet.title')}</SheetTitle>
              <SheetDescription>
                {item.name} <span className="num font-mono text-xs">{item.code}</span>
              </SheetDescription>
            </SheetHeader>

            <SheetBody className="space-y-4">
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('stockCardSheet.from')}
                  <Input type="date" value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} className="w-40" />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('stockCardSheet.to')}
                  <Input type="date" value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} className="w-40" />
                </label>
                <WarehouseFilter value={warehouseId} onChange={setWarehouseId} className="w-full sm:w-48" />
              </div>

              {query.isError && (
                <p role="alert" className="rounded-md border border-border bg-danger-subtle px-3 py-2 text-sm text-danger-text">
                  {errorMessage(query.error, t('stockCardSheet.loadError'))}
                </p>
              )}
              {card?.valueAvailableFrom && (
                <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">
                  {t('stockCardSheet.valueFrom', { date: formatDate(card.valueAvailableFrom) })}
                </p>
              )}
              {card?.warehouseId && (
                <p className="text-sm text-muted-foreground">{t('stockCardSheet.warehouseNote')}</p>
              )}

              {card && (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('stockCardSheet.columns.date')}</TableHead>
                        <TableHead>{t('stockCardSheet.columns.movement')}</TableHead>
                        <TableHead className="text-right">{t('stockCardSheet.columns.qty')}</TableHead>
                        <TableHead className="text-right">{t('stockCardSheet.columns.value')}</TableHead>
                        <TableHead className="text-right">{t('stockCardSheet.columns.balanceQty', { unit: item.unit })}</TableHead>
                        <TableHead className="text-right">{t('stockCardSheet.columns.balanceValue')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      <TableRow className="bg-muted/50">
                        <TableCell colSpan={4} className="font-medium">{t('stockCardSheet.opening')}</TableCell>
                        <TableCell className="num text-right">{formatQty(card.opening.qty)}</TableCell>
                        <TableCell className="num text-right">{money(card.opening.value)}</TableCell>
                      </TableRow>
                      {card.rows.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={6} className="text-center text-sm text-muted-foreground">{t('stockCardSheet.empty')}</TableCell>
                        </TableRow>
                      )}
                      {card.rows.map((r) => (
                        <TableRow key={r.id}>
                          <TableCell className="whitespace-nowrap">{formatDate(r.date)}</TableCell>
                          <TableCell className="min-w-[12rem]">
                            <div className="num font-mono text-xs">{r.movementNumber}</div>
                            <div className="text-xs text-muted-foreground">
                              {movementTypeLabel(r.movementType)}
                              {r.referenceNumber ? ` · ${referenceTypeLabel(r.referenceType)} ${r.referenceNumber}` : ''}
                              {r.warehouse && !card.warehouseId ? ` · ${r.warehouse.name}` : ''}
                            </div>
                          </TableCell>
                          <TableCell className={cn('num text-right', r.qty < 0 && 'text-danger-text')}>{signedQty(r.qty)}</TableCell>
                          <TableCell className="num text-right">{r.valueDelta !== 0 ? money(r.valueDelta) : '—'}</TableCell>
                          <TableCell className="num text-right">{formatQty(r.balanceQty)}</TableCell>
                          <TableCell className="num text-right">{money(r.balanceValue)}</TableCell>
                        </TableRow>
                      ))}
                      <TableRow className="bg-muted/50">
                        <TableCell colSpan={4} className="font-medium">{t('stockCardSheet.closing')}</TableCell>
                        <TableCell className="num text-right font-medium">{formatQty(card.closing.qty)}</TableCell>
                        <TableCell className="num text-right font-medium">{money(card.closing.value)}</TableCell>
                      </TableRow>
                    </TableBody>
                  </Table>
                </div>
              )}
              {query.isLoading && <p className="text-sm text-muted-foreground">{t('stockCardSheet.loading')}</p>}
            </SheetBody>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
