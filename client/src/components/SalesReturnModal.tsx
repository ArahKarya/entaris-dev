import { useState, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatRupiah } from '@/lib/format';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { NumberInput } from '@/components/ui/number-input';
import { Textarea } from '@/components/ui/textarea';
import { DateInput, DocumentPicker, Field, withValidDates } from '@/components/shared';
import {
  FooterButton,
  FormDialogBody,
  FormDialogFooter,
  FormDialogHeader,
  TableRegion,
} from '@/components/sales-a/overlay-parts';
import { formDialogClass, numberInputClass } from '@/components/sales-a/overlay-classes';
import { todayLocal } from '@/lib/date';
import { SalesReturnPreviewPanel } from '@/components/sales-return/SalesReturnPreviewPanel';
import { useSalesReturnPreview, type SalesReturnRequestLine } from '@/components/sales-return/useSalesReturnPreview';
import { DOCUMENT_PICKER_LIMIT, useDocumentPicker } from '@/hooks/useDocumentPicker';
import { returnSourceLabel, type ReturnSource } from '@/lib/returnSource';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

/** On a phone each line is a card and a cell carries its own label. */
const phoneCell = 'max-sm:block max-sm:p-0 max-sm:text-left max-sm:before:mb-1 max-sm:before:block max-sm:before:text-xs max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]';

interface Props {
  open: boolean;
  onClose: () => void;
  prefillInvoiceId?: string | null;
}

interface EligibleLine {
  salesInvoiceItemId: string;
  itemName: string;
  isInventory: boolean;
  warehouseName: string | null;
  unit: string;
  rate: number;
  discount: number;
  taxPct: number;
  quantity: number;
  alreadyReturned: number;
  remaining: number;
}

interface LineState {
  qty: string;
  restock: boolean;
}

const todayStr = () => todayLocal();

export default function SalesReturnModal({ open, onClose, prefillInvoiceId }: Props) {
  const { t } = useTranslation('sales');
  const queryClient = useQueryClient();
  const [invoiceId, setInvoiceId] = useState<string>('');
  const [date, setDate] = useState(todayStr());
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState<Record<string, LineState>>({});

  useEffect(() => {
    if (open) {
      setInvoiceId(prefillInvoiceId || '');
      setDate(todayStr());
      setReason('');
      setLines({});
    }
  }, [open, prefillInvoiceId]);

  // Through the return's own list: a role that returns goods may not have the right to Sales Invoices.
  const invoicePicker = useDocumentPicker<ReturnSource>({
    queryKey: ['sales-return-sources'],
    fetchPage: async (search) => (await api.get('/sales-returns/invoices', { params: { search: search || undefined, limit: DOCUMENT_PICKER_LIMIT } })).data,
    selectedId: invoiceId,
    enabled: open,
  });

  const { data: eligible, isLoading: eligibleLoading } = useQuery({
    queryKey: ['sales-return-eligible', invoiceId],
    queryFn: async () => {
      const r = await api.get(`/sales-returns/eligible/${invoiceId}`);
      return r.data as { invoice: any; lines: EligibleLine[] };
    },
    enabled: open && !!invoiceId,
  });

  const setLine = (id: string, patch: Partial<LineState>) =>
    setLines((prev) => {
      const cur = prev[id] ?? { qty: '', restock: true };
      return { ...prev, [id]: { ...cur, ...patch } };
    });

  const hasInvalidQty = (eligible?.lines ?? []).some((ln) => {
    const qty = Number(lines[ln.salesInvoiceItemId]?.qty ?? 0);
    return qty > ln.remaining + 1e-9;
  });

  // The lines as the server takes them; the same body goes to the preview and to the submit.
  const requestItems = useMemo<SalesReturnRequestLine[]>(
    () =>
      (eligible?.lines ?? []).flatMap((ln) => {
        const st = lines[ln.salesInvoiceItemId];
        const qty = Number(st?.qty ?? 0);
        if (!(qty > 0)) return [];
        return [{ salesInvoiceItemId: ln.salesInvoiceItemId, quantity: qty, restock: ln.isInventory ? st?.restock !== false : false }];
      }),
    [lines, eligible],
  );

  // Values come only from the server plan (potongan/biaya lain/PPh shares, AR vs credit split).
  const preview = useSalesReturnPreview(
    invoiceId && date && !hasInvalidQty && requestItems.length > 0 ? { salesInvoiceId: invoiceId, date, items: requestItems } : null,
    open,
  );

  const { key: idempotencyKey } = useIdempotencyKey(open);
  const mutation = useMutation({
    mutationFn: async () => {
      if (requestItems.length === 0) throw new Error(t('salesReturnModal.errors.noLines'));
      const r = await api.post('/sales-returns', { salesInvoiceId: invoiceId, date, reason: reason || null, items: requestItems }, { idempotencyKey });
      return r.data;
    },
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: ['sales-returns'] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
      if (res?.pendingApproval) toast.success(t('salesReturnModal.toast.pendingApproval'));
      else toast.success(t('salesReturnModal.toast.created'));
      onClose();
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('salesReturnModal.toast.createFailed'));
    },
  });

  // Retur boleh disimpan kalau ada minimal 1 qty terisi > 0, walau nilainya
  // Rp0 (mis. item titipan pelanggan dengan rate 0 — retur qty-only, tanpa
  // pengaruh nilai piutang/kredit, hanya mengembalikan stok fisik).
  const hasQty = requestItems.length > 0;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !mutation.isPending && onClose()}>
      <DialogContent className={`${formDialogClass} sm:max-w-4xl`}>
        <FormDialogHeader>
          <DialogTitle>{t('salesReturnModal.title')}</DialogTitle>
          <DialogDescription>{t('salesReturnModal.description')}</DialogDescription>
        </FormDialogHeader>

        <FormDialogBody>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t('salesReturnModal.fields.invoice')} required>
              {() => (
                <DocumentPicker
                  aria-label={t('salesReturnModal.fields.invoice')}
                  placeholder={t('salesReturnModal.fields.invoicePlaceholder')}
                  noneText={t('salesReturnModal.fields.invoiceNone')}
                  picker={invoicePicker}
                  value={invoiceId}
                  onChange={(v) => { setInvoiceId(v); setLines({}); }}
                  labelOf={returnSourceLabel}
                  selectedLabel={eligible?.invoice?.invoiceNumber}
                />
              )}
            </Field>
            <Field label={t('salesReturnModal.fields.date')} required>
              {(control) => <DateInput id={control.id} value={date} onChange={setDate} />}
            </Field>
          </div>

          {eligible?.invoice && (
            <p className="text-sm text-muted-foreground">
              {t('salesReturnModal.outstanding')}{' '}
              <span className="font-medium tabular-nums text-foreground">{formatRupiah(Number(eligible.invoice.outstanding))}</span>
              {' · '}{t('salesReturnModal.total')} <span className="tabular-nums">{formatRupiah(Number(eligible.invoice.grandTotal))}</span>
            </p>
          )}

          {invoiceId && (
            <TableRegion label={t('salesReturnModal.table.label')}>
              <table className="w-full text-sm max-sm:block">
                <thead className="bg-muted/50 text-left max-sm:hidden">
                  <tr>
                    <th scope="col" className="px-3 py-2">{t('salesReturnModal.table.item')}</th>
                    <th scope="col" className="px-3 py-2 text-right">{t('salesReturnModal.table.sold')}</th>
                    <th scope="col" className="px-3 py-2 text-right">{t('salesReturnModal.table.remaining')}</th>
                    <th scope="col" className="px-3 py-2 text-right">{t('salesReturnModal.table.returnQty')}</th>
                    <th scope="col" className="px-3 py-2 text-center">{t('salesReturnModal.table.restock')}</th>
                  </tr>
                </thead>
                <tbody className="max-sm:block">
                  {eligibleLoading && (
                    <tr><td colSpan={5} className="px-3 py-4 text-center text-muted-foreground">{t('salesReturnModal.loading')}</td></tr>
                  )}
                  {(eligible?.lines ?? []).map((ln) => {
                    const st = lines[ln.salesInvoiceItemId];
                    const qty = Number(st?.qty ?? 0);
                    const invalid = qty > ln.remaining + 1e-9;
                    const disabled = ln.remaining <= 0;
                    const errId = `ret-err-${ln.salesInvoiceItemId}`;
                    return (
                      <tr key={ln.salesInvoiceItemId} className="grid-cols-2 gap-3 border-t border-border max-sm:grid max-sm:p-3">
                        <td className="px-3 py-2 max-sm:col-span-full max-sm:p-0">
                          <div className="font-medium">{ln.itemName}</div>
                          <div className="text-xs text-muted-foreground">
                            {formatRupiah(ln.rate)}/{ln.unit}
                            {ln.discount > 0 ? ` · ${t('salesReturnModal.table.discount', { value: ln.discount })}` : ''}
                            {ln.taxPct > 0 ? ` · ${t('salesReturnModal.table.tax', { value: ln.taxPct })}` : ''}
                            {ln.warehouseName ? ` · ${ln.warehouseName}` : ''}
                          </div>
                        </td>
                        <td data-label={t('salesReturnModal.table.sold')} className={`px-3 py-2 text-right tabular-nums ${phoneCell}`}>{ln.quantity} {ln.unit}</td>
                        <td data-label={t('salesReturnModal.table.remaining')} className={`px-3 py-2 text-right tabular-nums ${phoneCell}`}>{ln.remaining} {ln.unit}</td>
                        <td data-label={t('salesReturnModal.table.returnQty')} className={`px-3 py-2 text-right ${phoneCell}`}>
                          <NumberInput
                            min={0} max={ln.remaining} step="any" disabled={disabled}
                            aria-label={t('salesReturnModal.table.returnQtyFor', { name: ln.itemName })}
                            aria-invalid={invalid || undefined}
                            aria-describedby={invalid ? errId : undefined}
                            className={`${numberInputClass} ml-auto w-28 max-sm:ml-0 max-sm:w-full ${invalid ? 'border-danger' : ''}`}
                            value={st?.qty ?? ''}
                            onChange={(e) => setLine(ln.salesInvoiceItemId, { qty: e.target.value })}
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
                              onCheckedChange={(checked) => setLine(ln.salesInvoiceItemId, { restock: checked === true })}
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
          )}

          {invoiceId && (
            <Field label={t('salesReturnModal.fields.reason')}>
              <Textarea
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('salesReturnModal.fields.reasonPlaceholder')}
              />
            </Field>
          )}

          {hasQty && !hasInvalidQty && <SalesReturnPreviewPanel state={preview} />}
        </FormDialogBody>

        <FormDialogFooter>
          <DialogClose asChild>
            <FooterButton variant="ghost" disabled={mutation.isPending}>{t('salesReturnModal.cancel')}</FooterButton>
          </DialogClose>
          <FooterButton
            onClick={withValidDates(() => mutation.mutate())}
            loading={mutation.isPending}
            disabled={!hasQty || hasInvalidQty || !!preview.error}
          >
            {mutation.isPending ? t('salesReturnModal.saving') : t('salesReturnModal.save')}
          </FooterButton>
        </FormDialogFooter>
      </DialogContent>
    </Dialog>
  );
}
