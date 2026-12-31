import { useState, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { DateInput, DocumentPicker, Field, withValidDates } from '@/components/shared';
import {
  FooterButton,
  FormDialogBody,
  FormDialogFooter,
  FormDialogHeader,
} from '@/components/sales-a/overlay-parts';
import { formDialogClass } from '@/components/sales-a/overlay-classes';
import { todayLocal } from '@/lib/date';
import { SalesReturnPreviewPanel } from '@/components/sales-return/SalesReturnPreviewPanel';
import { DeliveryReturnPreviewPanel } from '@/components/sales-return/DeliveryReturnPreviewPanel';
import { ReturnLinesTable } from '@/components/sales-return/ReturnLinesTable';
import { deliveryLines, invoiceLines, isAboveRemaining, type EligibleDelivery, type EligibleInvoice, type ReturnLineState, type NoteTypeName } from '@/components/sales-return/returnLines';
import { useSalesReturnPreview, type DeliveryReturnPreview, type SalesReturnPreview, type SalesReturnPreviewState, type SalesReturnRequest } from '@/components/sales-return/useSalesReturnPreview';
import { DOCUMENT_PICKER_LIMIT, useDocumentPicker } from '@/hooks/useDocumentPicker';
import { returnSourceLabel, type ReturnSource } from '@/lib/returnSource';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { approverName } from './approvals/approverName';

type SourceKind = 'invoice' | 'delivery';

/** Longest number the server takes (CreateSalesReturnSchema). */
const BUYER_NOTE_MAX = 100;

interface Props {
  open: boolean;
  onClose: () => void;
  prefillInvoiceId?: string | null;
  /** Opens on a Surat Jalan whose goods are not billed yet. */
  prefillDeliveryOrderId?: string | null;
}

const todayStr = () => todayLocal();

export default function SalesReturnModal({ open, onClose, prefillInvoiceId, prefillDeliveryOrderId }: Props) {
  const { t } = useTranslation(['sales', 'deliveryReturn', 'delivery']);
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<SourceKind>('invoice');
  const [sourceId, setSourceId] = useState<string>('');
  const [date, setDate] = useState(todayStr());
  const [reason, setReason] = useState('');
  const [buyerNoteNumber, setBuyerNoteNumber] = useState('');
  const [lines, setLines] = useState<Record<string, ReturnLineState>>({});
  const fromNote = kind === 'delivery';

  useEffect(() => {
    if (open) {
      setKind(prefillDeliveryOrderId ? 'delivery' : 'invoice');
      setSourceId(prefillDeliveryOrderId || prefillInvoiceId || '');
      setDate(todayStr());
      setReason('');
      setBuyerNoteNumber('');
      setLines({});
    }
  }, [open, prefillInvoiceId, prefillDeliveryOrderId]);

  const chooseSource = (id: string) => { setSourceId(id); setLines({}); };

  // Through the return's own list: a role that returns goods may not have the right to Sales Invoices.
  const picker = useDocumentPicker<ReturnSource>({
    queryKey: ['sales-return-sources', kind],
    fetchPage: async (search) => (await api.get('/sales-returns/invoices', {
      params: { ...(fromNote && { source: 'delivery' }), search: search || undefined, limit: DOCUMENT_PICKER_LIMIT },
    })).data,
    selectedId: sourceId,
    enabled: open,
  });

  const { data: eligibleInvoice, isLoading: invoiceLoading } = useQuery({
    queryKey: ['sales-return-eligible', sourceId],
    queryFn: async () => (await api.get<EligibleInvoice>(`/sales-returns/eligible/${sourceId}`)).data,
    enabled: open && !!sourceId && !fromNote,
  });
  const { data: eligibleNote, isLoading: noteLoading } = useQuery({
    queryKey: ['sales-return-eligible-delivery', sourceId],
    queryFn: async () => (await api.get<EligibleDelivery>(`/sales-returns/eligible-delivery/${sourceId}`)).data,
    enabled: open && !!sourceId && fromNote,
  });
  const eligibleLoading = invoiceLoading || noteLoading;
  const invoice = fromNote ? undefined : eligibleInvoice?.invoice;
  const note = fromNote ? eligibleNote?.deliveryOrder : undefined;
  const returnable = useMemo(
    () => (fromNote ? deliveryLines(eligibleNote?.lines ?? [], t) : invoiceLines(eligibleInvoice?.lines ?? [], t)),
    [fromNote, eligibleNote, eligibleInvoice, t],
  );

  const setLine = (id: string, patch: Partial<ReturnLineState>) =>
    setLines((prev) => {
      const cur = prev[id] ?? { qty: '', restock: true };
      return { ...prev, [id]: { ...cur, ...patch } };
    });

  const hasInvalidQty = returnable.some((ln) => isAboveRemaining(ln, lines[ln.id]));

  // The lines as the server takes them; the same body goes to the preview and to the submit.
  const request = useMemo<SalesReturnRequest | null>(() => {
    const chosen = returnable.flatMap((ln) => {
      const st = lines[ln.id];
      const quantity = Number(st?.qty ?? 0);
      return quantity > 0 ? [{ id: ln.id, quantity, restock: ln.isInventory && st?.restock !== false }] : [];
    });
    if (!sourceId || !date || chosen.length === 0) return null;
    return fromNote
      ? { deliveryOrderId: sourceId, date, items: chosen.map(({ id, ...line }) => ({ deliveryOrderItemId: id, ...line })) }
      : { salesInvoiceId: sourceId, date, items: chosen.map(({ id, ...line }) => ({ salesInvoiceItemId: id, ...line })) };
  }, [fromNote, sourceId, date, returnable, lines]);

  // Values come only from the server plan (potongan/biaya lain/PPh shares, AR vs credit split, cost of a note).
  const preview = useSalesReturnPreview<SalesReturnPreview | DeliveryReturnPreview>(hasInvalidQty ? null : request, open);

  const { key: idempotencyKey } = useIdempotencyKey(open);
  const mutation = useMutation({
    mutationFn: async () => {
      if (!request) throw new Error(t('salesReturnModal.errors.noLines'));
      const r = await api.post('/sales-returns', { ...request, reason: reason || null, ...(buyerNoteNumber.trim() && { buyerNoteNumber: buyerNoteNumber.trim() }) }, { idempotencyKey });
      return r.data;
    },
    onSuccess: (res: any) => {
      queryClient.invalidateQueries({ queryKey: ['sales-returns'] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
      if (fromNote) for (const key of ['delivery-orders', 'delivery-orders-pending', 'delivery-order-detail']) queryClient.invalidateQueries({ queryKey: [key] });
      if (res?.pendingApproval) toast.success(t('salesReturnModal.toast.pendingApproval', { approver: approverName(res) }));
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
  const hasQty = request !== null;

  const sourceLabel = fromNote ? t('deliveryReturn:form.note') : t('salesReturnModal.fields.invoice');
  const typeName = (type: string) => t(`delivery:types.${type as NoteTypeName}`);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !mutation.isPending && onClose()}>
      <DialogContent className={`${formDialogClass} sm:max-w-4xl`}>
        <FormDialogHeader>
          <DialogTitle>{t('salesReturnModal.title')}</DialogTitle>
          <DialogDescription>{t('deliveryReturn:form.description')}</DialogDescription>
        </FormDialogHeader>

        <FormDialogBody>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">{t('deliveryReturn:form.source')}</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(['invoice', 'delivery'] as const).map((value) => (
                <label key={value} className={cn('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5', kind === value ? 'border-primary bg-muted/40' : 'border-border')}>
                  <input
                    type="radio" name="sales-return-source" value={value} checked={kind === value} className="mt-1 accent-primary"
                    onChange={() => { setKind(value); chooseSource(''); }}
                  />
                  <span className="text-sm font-medium text-foreground">
                    {t(`deliveryReturn:form.sources.${value}`)}
                    <span className="block text-xs font-normal text-muted-foreground">{t(`deliveryReturn:form.sourceHints.${value}`)}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={sourceLabel} required>
              {() => (
                <DocumentPicker
                  aria-label={sourceLabel}
                  placeholder={fromNote ? t('deliveryReturn:form.notePlaceholder') : t('salesReturnModal.fields.invoicePlaceholder')}
                  noneText={fromNote ? t('deliveryReturn:form.noteNone') : t('salesReturnModal.fields.invoiceNone')}
                  picker={picker}
                  value={sourceId}
                  onChange={chooseSource}
                  labelOf={(r) => (r.noteType && r.noteType !== 'SALES' ? `${returnSourceLabel(r)} · ${typeName(r.noteType)}` : returnSourceLabel(r))}
                  selectedLabel={note?.doNumber ?? invoice?.invoiceNumber}
                />
              )}
            </Field>
            <Field label={t('salesReturnModal.fields.date')} required>
              {(control) => <DateInput id={control.id} value={date} onChange={setDate} />}
            </Field>
          </div>

          {invoice && (
            <p className="text-sm text-muted-foreground">
              {t('salesReturnModal.outstanding')}{' '}
              <span className="font-medium tabular-nums text-foreground">{formatRupiah(Number(invoice.outstanding))}</span>
              {' · '}{t('salesReturnModal.total')} <span className="tabular-nums">{formatRupiah(Number(invoice.grandTotal))}</span>
            </p>
          )}

          {note && (
            <p className="text-sm text-muted-foreground">
              {t('deliveryReturn:form.noteInfo', { customer: note.customer.name, type: typeName(note.noteType), date: formatDate(note.date) })}
            </p>
          )}

          {sourceId && (
            <ReturnLinesTable
              label={fromNote ? t('deliveryReturn:form.linesLabel') : t('salesReturnModal.table.label')}
              soldLabel={fromNote ? t('deliveryReturn:form.delivered') : t('salesReturnModal.table.sold')}
              lines={returnable}
              values={lines}
              loading={eligibleLoading}
              onChange={setLine}
            />
          )}

          {sourceId && (
            <Field label={t('deliveryReturn:form.buyerNote')} hint={t('deliveryReturn:form.buyerNoteHint')}>
              {(control) => <Input {...control} maxLength={BUYER_NOTE_MAX} value={buyerNoteNumber} onChange={(e) => setBuyerNoteNumber(e.target.value)} />}
            </Field>
          )}
          {sourceId && (
            <Field label={t('salesReturnModal.fields.reason')}>
              <Textarea
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('salesReturnModal.fields.reasonPlaceholder')}
              />
            </Field>
          )}

          {hasQty && !hasInvalidQty && (fromNote
            ? <DeliveryReturnPreviewPanel state={preview as SalesReturnPreviewState<DeliveryReturnPreview>} />
            : <SalesReturnPreviewPanel state={preview as SalesReturnPreviewState<SalesReturnPreview>} />)}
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
