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
import { DateInput } from '@/components/shared';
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

/** Columns of the full table; a phone shows the movement and one column with every figure. */
const wide = 'hidden sm:table-cell';

function BalanceRow({ label, balance, unit, strong = false }: { label: string; balance: StockCardResponse['opening']; unit: string; strong?: boolean }) {
  const figure = cn(wide, 'num text-right', strong && 'font-medium');
  return (
    <TableRow className="bg-muted/50">
      <TableCell className="font-medium sm:hidden">{label}</TableCell>
      <TableCell colSpan={4} className={cn(wide, 'font-medium')}>{label}</TableCell>
      <TableCell className={figure}>{formatQty(balance.qty)}</TableCell>
      <TableCell className={figure}>{money(balance.value)}</TableCell>
      <TableCell className="num whitespace-nowrap text-right sm:hidden">
        <div className="font-medium">{formatQty(balance.qty)} {unit}</div>
        {balance.value !== null && <div className="text-xs text-muted-foreground">{formatRupiah(balance.value)}</div>}
      </TableCell>
    </TableRow>
  );
}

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
                  <DateInput value={range.from} onChange={(day) => setRange((r) => ({ ...r, from: day }))} className="w-40" />
                </label>
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  {t('stockCardSheet.to')}
                  <DateInput value={range.to} onChange={(day) => setRange((r) => ({ ...r, to: day }))} className="w-40" />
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
                        <TableHead className={wide}>{t('stockCardSheet.columns.date')}</TableHead>
                        <TableHead>{t('stockCardSheet.columns.movement')}</TableHead>
                        <TableHead className={cn(wide, 'text-right')}>{t('stockCardSheet.columns.qty')}</TableHead>
                        <TableHead className={cn(wide, 'text-right')}>{t('stockCardSheet.columns.value')}</TableHead>
                        <TableHead className={cn(wide, 'text-right')}>{t('stockCardSheet.columns.balanceQty', { unit: item.unit })}</TableHead>
                        <TableHead className={cn(wide, 'text-right')}>{t('stockCardSheet.columns.balanceValue')}</TableHead>
                        <TableHead className="text-right sm:hidden">{t('stockCardSheet.columns.phone')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      <BalanceRow label={t('stockCardSheet.opening')} balance={card.opening} unit={item.unit} />
                      {card.rows.length === 0 && (
                        <TableRow>
                          <TableCell className="text-center text-sm text-muted-foreground" colSpan={6}>{t('stockCardSheet.empty')}</TableCell>
                        </TableRow>
                      )}
                      {card.rows.map((r) => (
                        <TableRow key={r.id}>
                          <TableCell className={cn(wide, 'whitespace-nowrap')}>{formatDate(r.date)}</TableCell>
                          <TableCell className="align-top sm:min-w-[12rem] sm:align-middle">
                            <div className="num text-xs text-muted-foreground sm:hidden">{formatDate(r.date)}</div>
                            <div className="num break-words font-mono text-xs">{r.movementNumber}</div>
                            <div className="text-xs text-muted-foreground">
                              {movementTypeLabel(r.movementType)}
                              {r.referenceNumber ? ` · ${referenceTypeLabel(r.referenceType)} ${r.referenceNumber}` : ''}
                              {r.warehouse && !card.warehouseId ? ` · ${r.warehouse.name}` : ''}
                            </div>
                          </TableCell>
                          <TableCell className={cn(wide, 'num text-right', r.qty < 0 && 'text-danger-text')}>{signedQty(r.qty)}</TableCell>
                          <TableCell className={cn(wide, 'num text-right')}>{r.valueDelta !== 0 ? money(r.valueDelta) : '—'}</TableCell>
                          <TableCell className={cn(wide, 'num text-right')}>{formatQty(r.balanceQty)}</TableCell>
                          <TableCell className={cn(wide, 'num text-right')}>{money(r.balanceValue)}</TableCell>
                          {/* Phones: the four figures stacked here because their columns are hidden. */}
                          <TableCell className="num whitespace-nowrap text-right align-top sm:hidden">
                            <div className={cn('font-medium', r.qty < 0 && 'text-danger-text')}>{signedQty(r.qty)}{r.qty !== 0 && ` ${item.unit}`}</div>
                            {r.valueDelta !== 0 && <div className="text-xs">{formatRupiah(r.valueDelta)}</div>}
                            <div className="mt-1 text-xs text-muted-foreground">{t('stockCardSheet.balance', { qty: formatQty(r.balanceQty), unit: item.unit })}</div>
                            {r.balanceValue !== null && <div className="text-xs text-muted-foreground">{formatRupiah(r.balanceValue)}</div>}
                          </TableCell>
                        </TableRow>
                      ))}
                      <BalanceRow label={t('stockCardSheet.closing')} balance={card.closing} unit={item.unit} strong />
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
