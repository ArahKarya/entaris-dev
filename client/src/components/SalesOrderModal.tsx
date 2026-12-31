import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '@/lib/api';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { Plus, Trash2 } from 'lucide-react';
import { formatRupiah } from '@/lib/format';
import { PickerSelect } from '@/components/sales-a/PickerSelect';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { cents } from '@/components/sales-a/sales-order-share';
import { SourceTotals } from '@/components/sales-a/SourceTotals';
import { OptionSelect } from '@/components/sales-a/OptionSelect';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { DateInput, Field, StockUnitField } from '@/components/shared';
import {
  FooterButton,
  FormDialogBody,
  FormDialogFooter,
  FormDialogHeader,
  FormError,
  TableRegion,
} from '@/components/sales-a/overlay-parts';
import { formDialogClass, formShellClass, numberInputClass } from '@/components/sales-a/overlay-classes';
import { toast } from 'sonner';
import { todayLocal } from '@/lib/date';
import { carriedVatPct, pickedVatPct, salesVatOn, showsVat, vatHint } from './sales-a/sales-vat';
import { useSalesVat, useVatSettings } from './sales-a/useSalesVat';
import { VatPctInput } from './sales-a/VatPctInput';
import { cardsBelowLg as cards } from './sales-a/line-cards';

interface SOItem {
  id: string;
  inventoryItemId: string;
  itemName: string;
  quantity: number;
  unit: string;
  rate: number;
  discount: number;
  taxPct: number;
  pphPct: number;
  description: string;
}

const UNITS = ['Kg', 'Ton', 'Sak', 'Liter', 'Pcs', 'Box', 'Unit', 'Set', 'Meter', 'Jasa'];

const defaultItem = (): SOItem => ({
  id: crypto.randomUUID(),
  inventoryItemId: '',
  itemName: '',
  quantity: 1,
  unit: 'Kg',
  rate: 0,
  discount: 0,
  taxPct: 0,
  pphPct: 0,
  description: '',
});

interface Props {
  isOpen: boolean;
  onClose: () => void;
  editTarget?: any | null;
}

const SalesOrderModal: React.FC<Props> = ({ isOpen, onClose, editTarget }) => {
  const { t } = useTranslation(['sales', 'vat']);
  const { key: idempotencyKey } = useIdempotencyKey(isOpen);
  const isEdit = Boolean(editTarget?.id);
  const today = todayLocal();

  const [date, setDate] = useState(today);
  const [expectedDelivery, setExpectedDelivery] = useState('');
  const [partyId, setPartyId] = useState('');
  const [customerRefNo, setCustomerRefNo] = useState('');
  const [notes, setNotes] = useState('');
  const [potongan, setPotongan] = useState(0);
  const [biayaLain, setBiayaLain] = useState(0);
  const [items, setItems] = useState<SOItem[]>([defaultItem()]);
  // Source quotation link (edit keeps it; "dari penawaran" prefill sets it).
  const [quotationId, setQuotationId] = useState<string | null>(null);
  const [quotationNumber, setQuotationNumber] = useState('');
  const [error, setError] = useState('');
  // Total of the source quotation: from the prefill, or from the stored order being edited.
  const quotationTotal = Number(editTarget?.source?.total ?? editTarget?.quotation?.grandTotal ?? 0);

  const queryClient = useQueryClient();

  const partyPicker = usePartyPicker({ type: 'Customer', selectedId: partyId || null, known: editTarget?.customer ?? null });

  const { data: inventoryItems } = useQuery({
    queryKey: ['inventory-items-active'],
    queryFn: async () => {
      const res = await api.get('/inventory/items');
      const all: any[] = res.data.data ?? res.data;
      return all.filter((i: any) => i.isActive !== false);
    },
  });

  const isWapu = !!partyPicker.selectedParty?.isWapu;
  const vatSettings = useVatSettings();
  const vat = useSalesVat(date, isWapu);
  // A stored order keeps its rates; on a new one a WAPU Customer is charged no PPN.
  useEffect(() => {
    if (isWapu && !isEdit) setItems((prev) => prev.map((it) => (it.taxPct > 0 ? { ...it, taxPct: 0 } : it)));
  }, [isWapu, isEdit]);

  useEffect(() => {
    if (!isOpen) return;
    if (editTarget) {
      setDate(editTarget.date ? new Date(editTarget.date).toISOString().split('T')[0] : today);
      setQuotationId(editTarget.quotationId ?? null);
      setQuotationNumber(editTarget.quotation?.quotationNumber ?? editTarget.quotationNumber ?? '');
      setExpectedDelivery(editTarget.expectedDelivery ? new Date(editTarget.expectedDelivery).toISOString().split('T')[0] : '');
      setPartyId(editTarget.partyId || '');
      setCustomerRefNo(editTarget.customerRefNo || '');
      setNotes(editTarget.notes || '');
      setPotongan(Number(editTarget.potongan) || 0);
      setBiayaLain(Number(editTarget.biayaLain) || 0);
      if (editTarget.items?.length) {
        setItems(editTarget.items.map((it: any) => ({
          id: crypto.randomUUID(),
          inventoryItemId: it.inventoryItemId || '',
          itemName: it.itemName || '',
          quantity: Number(it.quantity) || 1,
          unit: it.unit || 'Kg',
          rate: Number(it.rate) || 0,
          discount: Number(it.discount) || 0,
          // An order from before PPN per line has one rate for all of it.
          taxPct: carriedVatPct({ taxPct: it.taxPct ?? editTarget.taxPct, vatStatus: it.vatStatus }, editTarget.sourceDate, vatSettings, salesVatOn(vatSettings, today, false)),
          pphPct: Number(it.pphPct) || 0,
          description: it.description || '',
        })));
      } else {
        setItems([defaultItem()]);
      }
    } else {
      setDate(today);
      setExpectedDelivery('');
      setPartyId('');
      setCustomerRefNo('');
      setNotes('');
      setPotongan(0);
      setBiayaLain(0);
      setItems([defaultItem()]);
      setQuotationId(null);
      setQuotationNumber('');
    }
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, editTarget?.id, editTarget?.quotationId]);


  const itemOptions = useMemo(
    () => (inventoryItems || []).map((i: any) => ({ value: i.id, label: i.name, subtitle: i.code })),
    [inventoryItems],
  );

  const computeAmount = (qty: number, rate: number, disc: number) => {
    const gross = qty * rate;
    return Math.round(gross * (1 - disc / 100) * 100) / 100;
  };

  const totals = useMemo(() => {
    const subtotal = items.reduce((s, it) => s + computeAmount(it.quantity, it.rate, it.discount), 0);
    // Same formula as the server (services/salesDocTotals.ts): PPN and PPh on the lines before the discount.
    const tax = cents(items.reduce((s, it) => s + (computeAmount(it.quantity, it.rate, it.discount) * it.taxPct) / 100, 0));
    const pph = cents(items.reduce((s, it) => s + (computeAmount(it.quantity, it.rate, it.discount) * it.pphPct) / 100, 0));
    const grandTotal = cents(subtotal + tax - pph - potongan + biayaLain);
    return { subtotal, tax, pph, grandTotal };
  }, [items, potongan, biayaLain]);

  const updateItem = (id: string, patch: Partial<SOItem>) => {
    setItems((arr) => arr.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  };

  const onPickInventory = (rowId: string, invId: string) => {
    const inv = inventoryItems?.find((i: any) => i.id === invId);
    if (!inv) return;
    updateItem(rowId, {
      inventoryItemId: invId,
      itemName: inv.name,
      unit: inv.unit || 'Kg',
      taxPct: pickedVatPct(inv.vatStatus, vat, items.find((it) => it.id === rowId)?.taxPct ?? 0),
    });
  };

  const showVat = showsVat(vat, items);
  /** Without a tax status one rate still serves the whole order, so a new line starts with the last one's. */
  const newLine = (lines: readonly SOItem[]): SOItem => ({ ...defaultItem(), taxPct: vat.regime === 'UNSET' ? lines.at(-1)?.taxPct ?? 0 : 0 });

  const mutation = useMutation({
    mutationFn: async () => {
      const payload = {
        date,
        expectedDelivery: expectedDelivery || null,
        partyId,
        customerRefNo: customerRefNo || null,
        quotationId,
        notes: notes || null,
        potongan,
        biayaLain,
        items: items.map((it) => ({
          inventoryItemId: it.inventoryItemId || null,
          itemName: it.itemName,
          quantity: it.quantity,
          unit: it.unit,
          rate: it.rate,
          discount: it.discount,
          taxPct: it.taxPct,
          pphPct: it.pphPct,
          amount: computeAmount(it.quantity, it.rate, it.discount),
          description: it.description || null,
        })),
      };
      if (isEdit) {
        const res = await api.put(`/sales-orders/${editTarget.id}`, payload);
        return res.data;
      }
      const res = await api.post('/sales-orders', payload, { idempotencyKey });
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
      toast.success(isEdit ? t('salesOrderModal.toast.updated') : t('salesOrderModal.toast.created'));
      onClose();
    },
    onError: (err: any) => {
      const msg = err?.response?.data?.error || err?.response?.data?.message || err?.message || t('salesOrderModal.errors.saveFailed');
      setError(msg);
    },
  });

  const handleSubmit = () => {
    setError('');
    if (!partyId) { setError(t('salesOrderModal.errors.customerRequired')); return; }
    if (items.length === 0) { setError(t('salesOrderModal.errors.noItems')); return; }
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it.itemName) { setError(t('salesOrderModal.errors.itemNameRequired', { row: i + 1 })); return; }
      if (it.quantity <= 0) { setError(t('salesOrderModal.errors.qtyPositive', { row: i + 1 })); return; }
    }
    mutation.mutate();
  };

  const num = (setter: (n: number) => void) => (e: React.ChangeEvent<HTMLInputElement>) => setter(Number(e.target.value));

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <DialogContent className={`${formDialogClass} sm:max-w-5xl`}>
        <form
          noValidate
          onSubmit={(e) => { e.preventDefault(); handleSubmit(); }}
          className={formShellClass}
        >
          <FormDialogHeader>
            <DialogTitle>{isEdit ? t('salesOrderModal.titleEdit') : t('salesOrderModal.titleCreate')}</DialogTitle>
            <DialogDescription>{t('salesOrderModal.description')}</DialogDescription>
          </FormDialogHeader>

          <FormDialogBody>
            {quotationId && (
              <p className="rounded-md bg-info-subtle px-3 py-2 text-xs text-info-text">
                {t('salesOrderModal.fromQuotation')} <span className="font-mono font-semibold">{quotationNumber || '—'}</span>
              </p>
            )}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4">
              <Field label={t('salesOrderModal.fields.date')}>
                {(c) => <DateInput id={c.id} value={date} onChange={setDate} />}
              </Field>
              <Field label={t('salesOrderModal.fields.expectedDelivery')}>
                {(c) => <DateInput id={c.id} value={expectedDelivery} onChange={setExpectedDelivery} />}
              </Field>
              <Field label={t('salesOrderModal.fields.customer')} required className="md:col-span-2">
                {() => (
                  <PickerSelect
                    aria-label={t('salesOrderModal.fields.customer')}
                    value={partyId}
                    onChange={setPartyId}
                    {...partyPicker.pickerProps}
                    placeholder={t('salesOrderModal.fields.customerPlaceholder')}
                  />
                )}
              </Field>
              <Field label={t('salesOrderModal.fields.customerRefNo')} className="md:col-span-2">
                <Input value={customerRefNo} onChange={(e) => setCustomerRefNo(e.target.value)} placeholder={t('salesOrderModal.fields.optional')} autoComplete="off" />
              </Field>
              <Field label={t('salesOrderModal.fields.notes')} className="md:col-span-2">
                <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('salesOrderModal.fields.optional')} autoComplete="off" />
              </Field>
            </div>

            <div className="overflow-hidden rounded-lg border border-border">
              <TableRegion label={t('salesOrderModal.table.label')} className="rounded-none border-0">
                <table className={cards.table}>
                  <thead className={`bg-muted/50 ${cards.head}`}>
                    <tr>
                      <th scope="col" className="min-w-[220px] px-3 py-2 text-left text-xs font-medium">{t('salesOrderModal.table.item')}</th>
                      <th scope="col" className="w-32 min-w-[130px] px-2 py-2 text-right text-xs font-medium">{t('salesOrderModal.table.qty')}</th>
                      <th scope="col" className="w-28 min-w-[104px] px-2 py-2 text-left text-xs font-medium">{t('salesOrderModal.table.unit')}</th>
                      <th scope="col" className="w-36 min-w-[150px] px-2 py-2 text-right text-xs font-medium">{t('salesOrderModal.table.rate')}</th>
                      <th scope="col" className="w-24 min-w-[92px] px-2 py-2 text-right text-xs font-medium">{t('salesOrderModal.table.discount')}</th>
                      {showVat && <th scope="col" className="w-24 min-w-[92px] px-2 py-2 text-right text-xs font-medium">{t('vat:sales.pct')}</th>}
                      <th scope="col" className="w-24 min-w-[92px] px-2 py-2 text-right text-xs font-medium">{t('salesOrderModal.table.pph')}</th>
                      <th scope="col" className="w-32 px-3 py-2 text-right text-xs font-medium">{t('salesOrderModal.table.subtotal')}</th>
                      <th scope="col" className="w-12 px-1 py-2"><span className="sr-only">{t('salesOrderModal.table.actions')}</span></th>
                    </tr>
                  </thead>
                  <tbody className={cards.body}>
                    {items.map((it, idx) => (
                      <tr key={it.id} className={`border-t border-border first:border-t-0 ${cards.row}`}>
                        <td data-label={t('salesOrderModal.table.item')} className={`px-3 py-2 ${cards.cell} ${cards.item} max-lg:pr-12`}>
                          <PickerSelect
                            aria-label={t('salesOrderModal.table.itemRow', { row: idx + 1 })}
                            value={it.inventoryItemId}
                            onChange={(v) => onPickInventory(it.id, v)}
                            options={itemOptions}
                            placeholder={t('salesOrderModal.table.itemPlaceholder')}
                          />
                        </td>
                        <td data-label={t('salesOrderModal.table.qty')} className={`px-2 py-2 ${cards.cell}`}>
                          <NumberInput
                            aria-label={t('salesOrderModal.table.qtyRow', { row: idx + 1 })}
                            value={it.quantity}
                            onChange={(e) => updateItem(it.id, { quantity: Number(e.target.value) })}
                            className={numberInputClass}
                            min={0}
                            step="0.001"
                          />
                        </td>
                        <td data-label={t('salesOrderModal.table.unit')} className={`px-2 py-2 ${cards.cell}`}>
                          <StockUnitField
                            aria-label={t('salesOrderModal.table.unitRow', { row: idx + 1 })}
                            inventoryItemId={it.inventoryItemId}
                            stockItems={inventoryItems}
                            unit={it.unit}
                            onChange={(v) => updateItem(it.id, { unit: v })}
                          >
                            <OptionSelect
                              aria-label={t('salesOrderModal.table.unitRow', { row: idx + 1 })}
                              value={it.unit}
                              onChange={(v) => updateItem(it.id, { unit: v })}
                              options={UNITS.map((u) => ({ value: u, label: u }))}
                            />
                          </StockUnitField>
                        </td>
                        <td data-label={t('salesOrderModal.table.rate')} className={`px-2 py-2 ${cards.cell}`}>
                          <NumberInput
                            step="0.01"
                            aria-label={t('salesOrderModal.table.rateRow', { row: idx + 1 })}
                            value={it.rate}
                            onChange={(e) => updateItem(it.id, { rate: Number(e.target.value) })}
                            className={numberInputClass}
                            min={0}
                          />
                        </td>
                        <td data-label={t('salesOrderModal.table.discount')} className={`px-2 py-2 ${cards.cell}`}>
                          <NumberInput
                            step="0.01"
                            aria-label={t('salesOrderModal.table.discountRow', { row: idx + 1 })}
                            value={it.discount}
                            onChange={(e) => updateItem(it.id, { discount: Number(e.target.value) })}
                            className={numberInputClass}
                            min={0}
                            max={100}
                          />
                        </td>
                        {showVat && (
                          <td data-label={t('vat:sales.pct')} className={`px-2 py-2 ${cards.cell}`}>
                            <VatPctInput
                              label={t('vat:sales.pctRow', { row: idx + 1 })}
                              value={it.taxPct}
                              onChange={(pct) => updateItem(it.id, { taxPct: pct })}
                              hint={vatHint(it, inventoryItems, undefined, vat)}
                            />
                          </td>
                        )}
                        <td data-label={t('salesOrderModal.table.pph')} className={`px-2 py-2 ${cards.cell}`}>
                          <NumberInput
                            step="0.01"
                            aria-label={t('salesOrderModal.table.pphRow', { row: idx + 1 })}
                            value={it.pphPct || ''}
                            onChange={(e) => updateItem(it.id, { pphPct: Math.max(0, Math.min(100, Number(e.target.value))) })}
                            placeholder="0"
                            className={numberInputClass}
                            min={0}
                            max={100}
                          />
                        </td>
                        <td data-label={t('salesOrderModal.table.subtotal')} className={`px-3 py-2 text-right tabular-nums ${cards.total}`}>
                          {formatRupiah(computeAmount(it.quantity, it.rate, it.discount))}
                        </td>
                        <td className={`px-1 text-center ${cards.remove}`}>
                          {items.length > 1 && (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="text-danger-text max-sm:size-11"
                              aria-label={t('salesOrderModal.table.removeRow', { row: idx + 1 })}
                              onClick={() => setItems((arr) => arr.filter((x) => x.id !== it.id))}
                            >
                              <Trash2 aria-hidden />
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableRegion>
              <div className="border-t border-border bg-muted/30 px-3 py-2">
                <Button variant="ghost" size="sm" className="text-primary max-sm:h-11" onClick={() => setItems((arr) => [...arr, newLine(arr)])}>
                  <Plus aria-hidden /> {t('salesOrderModal.table.addRow')}
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-1">
                <Field label={t('salesOrderModal.fields.discountAmount')}>
                  <NumberInput step="0.01" value={potongan} onChange={num(setPotongan)} className={numberInputClass} min={0} />
                </Field>
                <Field label={t('salesOrderModal.fields.otherCosts')}>
                  <NumberInput step="0.01" value={biayaLain} onChange={num(setBiayaLain)} className={numberInputClass} />
                </Field>
              </div>
              <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{t('salesOrderModal.totals.subtotal')}</span>
                  <span className="tabular-nums">{formatRupiah(totals.subtotal)}</span>
                </div>
                {showVat && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">{t('vat:sales.total')}</span>
                    <span className="tabular-nums">{formatRupiah(totals.tax)}</span>
                  </div>
                )}
                {totals.pph > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">{t('salesOrderModal.totals.pph')}</span>
                    <span className="tabular-nums text-warning-text">− {formatRupiah(totals.pph)}</span>
                  </div>
                )}
                <div className="flex justify-between border-t border-border pt-1.5 text-base font-semibold">
                  <span>{t('salesOrderModal.totals.grandTotal')}</span>
                  <span className="tabular-nums text-primary">{formatRupiah(totals.grandTotal)}</span>
                </div>
                {quotationId && quotationTotal > 0 && (
                  <SourceTotals
                    sources={[{ key: quotationId, label: t('sourceTotals.quotation', { number: quotationNumber }), amount: quotationTotal }]}
                    total={totals.grandTotal}
                  />
                )}
              </div>
            </div>

            <FormError>{error}</FormError>
          </FormDialogBody>

          <FormDialogFooter>
            <DialogClose asChild>
              <FooterButton variant="ghost" disabled={mutation.isPending}>{t('salesOrderModal.cancel')}</FooterButton>
            </DialogClose>
            <FooterButton type="submit" loading={mutation.isPending}>
              {mutation.isPending ? t('salesOrderModal.saving') : isEdit ? t('salesOrderModal.saveChanges') : t('salesOrderModal.saveDraft')}
            </FooterButton>
          </FormDialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

export default SalesOrderModal;
