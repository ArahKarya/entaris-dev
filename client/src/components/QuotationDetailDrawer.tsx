import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Loader2, Send, CheckCircle2, XCircle, FileCheck2, Download, Edit3, Trash2, Ban, ClipboardList, FileText } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { can, cap } from '@/lib/permissions';
import { formatRupiah, formatDate } from '@/lib/format';
import { Button, buttonVariants } from '@/components/ui/button';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { ConfirmDialog, LoadingState, StatusBadge } from '@/components/shared';
import { cn } from '@/lib/utils';
import {
  TableRegion,
} from '@/components/sales-a/overlay-parts';
import { PDFDownloadLink } from '@react-pdf/renderer';
import QuotationPDF from '../lib/pdf/QuotationPDF';
import { useCompanyPDF } from '../lib/pdf/useCompanyPDF';
import { canCreateSalesOrderFromQuotation } from './sales/so-from-quotation';
import { todayLocal } from '@/lib/date';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

interface Props {
  quotationId: string | null;
  onClose: () => void;
  onEdit?: (q: any) => void;
}

const QuotationDetailDrawer: React.FC<Props> = ({ quotationId, onClose, onEdit }) => {
  const { t } = useTranslation('sales');
  const isOpen = quotationId !== null;

  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const company = useCompanyPDF();

  const [confirmAction, setConfirmAction] = useState<null | 'send' | 'accept' | 'cancel' | 'delete'>(null);
  const [rejectOpen, setRejectOpen] = useState(false);

  const { data: q, isLoading } = useQuery({
    queryKey: ['quotation', quotationId],
    queryFn: async () => {
      const res = await api.get(`/quotations/${quotationId}`);
      return res.data;
    },
    enabled: isOpen,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['quotations'] });
    queryClient.invalidateQueries({ queryKey: ['quotation', quotationId] });
  };

  const sendMut = useMutation({
    mutationFn: () => api.patch(`/quotations/${quotationId}/send`),
    onSuccess: () => { toast.success(t('quotationDetailDrawer.toast.sent')); invalidate(); },
    onError: (e: any) => toast.error(e.response?.data?.error ?? t('quotationDetailDrawer.errors.sendFailed')),
  });
  const acceptMut = useMutation({
    mutationFn: () => api.patch(`/quotations/${quotationId}/accept`),
    onSuccess: () => { toast.success(t('quotationDetailDrawer.toast.accepted')); invalidate(); },
    onError: (e: any) => toast.error(e.response?.data?.error ?? t('quotationDetailDrawer.errors.acceptFailed')),
  });
  const rejectMut = useMutation({
    mutationFn: (reason: string) => api.patch(`/quotations/${quotationId}/reject`, { reason }),
    onSuccess: () => { toast.success(t('quotationDetailDrawer.toast.rejected')); invalidate(); setRejectOpen(false); },
    onError: (e: any) => toast.error(e.response?.data?.error ?? t('quotationDetailDrawer.errors.rejectFailed')),
  });
  const cancelMut = useMutation({
    mutationFn: () => api.patch(`/quotations/${quotationId}/cancel`),
    onSuccess: () => { toast.success(t('quotationDetailDrawer.toast.cancelled')); invalidate(); },
    onError: (e: any) => toast.error(e.response?.data?.error ?? t('quotationDetailDrawer.errors.cancelFailed')),
  });
  const deleteMut = useMutation({
    mutationFn: () => api.delete(`/quotations/${quotationId}`),
    onSuccess: () => { toast.success(t('quotationDetailDrawer.toast.deleted')); invalidate(); onClose(); },
    onError: (e: any) => toast.error(e.response?.data?.error ?? t('quotationDetailDrawer.errors.deleteFailed')),
  });

  const { key: idempotencyKey } = useIdempotencyKey(quotationId);
  const convertMut = useMutation({
    mutationFn: async () => {
      // Fetch prefill payload from server
      const payloadRes = await api.get(`/quotations/${quotationId}/convert-payload`);
      const p = payloadRes.data;
      // Create sales invoice via existing endpoint (which posts GL)
      const dueDate = todayLocal(30);
      const invRes = await api.post('/sales/invoices', {
        date: todayLocal(),
        dueDate,
        partyId: p.partyId,
        items: p.items.map((it: any) => ({
          itemType: it.itemType,
          inventoryItemId: it.inventoryItemId,
          serviceItemId: it.serviceItemId,
          accountId: it.accountId,
          itemName: it.itemName,
          quantity: it.quantity,
          unit: it.unit,
          rate: it.rate,
          discount: it.discount,
          taxPct: it.taxPct,
          pphPct: it.pphPct,
          description: it.description,
        })),
        potongan: p.potongan,
        biayaLain: p.biayaLain,
        labelPotongan: p.labelPotongan,
        labelBiaya: p.labelBiaya,
        terms: p.terms,
        notes: p.notes
          ? `${p.notes}\n\n${t('quotationDetailDrawer.convertedFromNote', { number: p.quotationNumber })}`
          : t('quotationDetailDrawer.convertedFromNote', { number: p.quotationNumber }),
        allowNegativeStock: false,
      }, { idempotencyKey });
      const invoice = invRes.data;
      // Link back to quotation
      await api.post(`/quotations/${quotationId}/link`, { salesInvoiceId: invoice.id });
      return invoice;
    },
    onSuccess: (invoice) => {
      toast.success(t('quotationDetailDrawer.toast.invoiceCreated', { number: invoice.invoiceNumber }));
      invalidate();
      queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      queryClient.invalidateQueries({ queryKey: ['coa'] });
      onClose();
      navigate('/sales');
    },
    onError: (e: any) => toast.error(e.response?.data?.error ?? t('quotationDetailDrawer.errors.convertFailed')),
  });

  if (!isOpen) return null;

  // An SO already made from it means billing goes through the SO, not a direct invoice.
  const canEdit = can('quotation', 'edit');
  const canConvert = canEdit && can('sales_invoice', 'edit') && q && q.status === 'Accepted' && !q.salesInvoice && !(q.salesOrders ?? []).length;
  const canCreateSo = can('sales_order', 'edit') && canCreateSalesOrderFromQuotation(q);
  const canCancel = canEdit && cap('doc.cancel') && q && ['Sent', 'Accepted', 'Rejected', 'Expired'].includes(q.status) && !q.convertedAt;
  const footBtn = 'max-sm:h-11';

  return (
    <>
      <Sheet open onOpenChange={(open) => !open && onClose()}>
        <SheetContent size="md">
          <SheetHeader>
            <SheetTitle>{t('quotationDetailDrawer.title')}</SheetTitle>
            <SheetDescription className="font-mono">{q ? q.quotationNumber : t('quotationDetailDrawer.loading')}</SheetDescription>
          </SheetHeader>

          <SheetBody className="space-y-4">
            {isLoading || !q ? (
              <LoadingState label={t('quotationDetailDrawer.loadingQuotation')} />
            ) : (
              <>
                <div className="space-y-2 rounded-lg bg-muted/40 p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase text-muted-foreground">{t('quotationDetailDrawer.fields.status')}</span>
                    <StatusBadge status={q.status} docType="quotation" />
                  </div>
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">{t('quotationDetailDrawer.fields.date')}</span>
                    <span className="font-medium text-foreground">{formatDate(q.date)}</span>
                  </div>
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">{t('quotationDetailDrawer.fields.validUntil')}</span>
                    <span className="font-medium text-foreground">{formatDate(q.validUntil)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">{t('quotationDetailDrawer.fields.customer')}</span>
                    <span className="font-medium text-foreground">{q.customer?.name}</span>
                  </div>
                  {q.salesInvoice && (
                    <div className="flex items-center justify-between border-t border-border pt-1 text-xs">
                      <span className="text-muted-foreground">{t('quotationDetailDrawer.fields.salesInvoice')}</span>
                      <span className="font-mono text-success-text">{q.salesInvoice.invoiceNumber}</span>
                    </div>
                  )}
                  {(q.salesOrders ?? []).length > 0 && (
                    <div className="flex items-center justify-between gap-2 border-t border-border pt-1 text-xs">
                      <span className="text-muted-foreground">{t('quotationDetailDrawer.fields.salesOrder')}</span>
                      <span className="font-mono text-success-text">
                        {q.salesOrders.map((so: { soNumber: string }) => so.soNumber).join(', ')}
                      </span>
                    </div>
                  )}
                  {q.rejectReason && (
                    <div className="border-t border-border pt-1 text-xs">
                      <span className="text-muted-foreground">{t('quotationDetailDrawer.fields.rejectReason')} </span>
                      <span className="italic text-danger-text">{q.rejectReason}</span>
                    </div>
                  )}
                </div>

                <div>
                  <h4 className="mb-2 text-sm font-semibold text-foreground">{t('quotationDetailDrawer.items.title')}</h4>
                  <TableRegion label={t('quotationDetailDrawer.items.tableLabel')}>
                    <table className="w-full min-w-[420px] text-xs">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          <th scope="col" className="px-2 py-1.5 text-left">{t('quotationDetailDrawer.items.item')}</th>
                          <th scope="col" className="px-2 py-1.5 text-right">{t('quotationDetailDrawer.items.qty')}</th>
                          <th scope="col" className="px-2 py-1.5 text-right">{t('quotationDetailDrawer.items.price')}</th>
                          <th scope="col" className="px-2 py-1.5 text-right">{t('quotationDetailDrawer.items.total')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(q.items ?? []).map((it: any) => (
                          <tr key={it.id} className="border-b border-border/50">
                            <td className="px-2 py-1.5">
                              <p className="font-medium text-foreground">{it.itemName}</p>
                              {it.description && <p className="text-[11px] text-muted-foreground">{it.description}</p>}
                            </td>
                            <td className="px-2 text-right tabular-nums">{Number(it.quantity)} {it.unit}</td>
                            <td className="px-2 text-right tabular-nums">{formatRupiah(Number(it.rate))}</td>
                            <td className="px-2 text-right font-semibold tabular-nums">{formatRupiah(Number(it.amount))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableRegion>
                </div>

                <div className="space-y-1 rounded-lg bg-muted/40 p-3 text-sm">
                  <div className="flex justify-between"><span className="text-muted-foreground">{t('quotationDetailDrawer.summary.subtotal')}</span>
                    <span className="tabular-nums">{formatRupiah(Number(q.subtotal))}</span></div>
                  {Number(q.potongan) > 0 && (
                    <div className="flex justify-between"><span className="text-muted-foreground">{q.labelPotongan ?? t('quotationDetailDrawer.summary.discount')}</span>
                      <span className="tabular-nums">−{formatRupiah(Number(q.potongan))}</span></div>
                  )}
                  {Number(q.biayaLain) !== 0 && (
                    <div className="flex justify-between"><span className="text-muted-foreground">{q.labelBiaya ?? t('quotationDetailDrawer.summary.otherCosts')}</span>
                      <span className="tabular-nums">{formatRupiah(Number(q.biayaLain))}</span></div>
                  )}
                  <div className="flex justify-between border-t border-border pt-1 font-bold">
                    <span>{t('quotationDetailDrawer.summary.grandTotal')}</span>
                    <span className="tabular-nums text-primary">{formatRupiah(Number(q.grandTotal))}</span>
                  </div>
                </div>

                {(q.notes || q.terms) && (
                  <div className="space-y-2 text-xs">
                    {q.notes && (
                      <div>
                        <p className="mb-1 font-semibold text-foreground">{t('quotationDetailDrawer.fields.notes')}</p>
                        <p className="whitespace-pre-line text-muted-foreground">{q.notes}</p>
                      </div>
                    )}
                    {q.terms && (
                      <div>
                        <p className="mb-1 font-semibold text-foreground">{t('quotationDetailDrawer.fields.terms')}</p>
                        <p className="whitespace-pre-line text-muted-foreground">{q.terms}</p>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </SheetBody>

          {q && (
            <SheetFooter className="flex-wrap sm:justify-between">
              <div className="flex flex-col-reverse gap-2 sm:flex-row">
                {canEdit && q.status === 'Draft' && (
                  <Button variant="ghost" className={cn('text-danger-text', footBtn)} onClick={() => setConfirmAction('delete')}>
                    <Trash2 aria-hidden /> {t('quotationDetailDrawer.actions.delete')}
                  </Button>
                )}
                {canCancel && (
                  <Button variant="ghost" className={cn('text-danger-text', footBtn)} onClick={() => setConfirmAction('cancel')} disabled={cancelMut.isPending}>
                    <Ban aria-hidden /> {t('quotationDetailDrawer.actions.cancel')}
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-row sm:flex-wrap [&>*:only-child]:col-span-2">
                <PDFDownloadLink
                  document={<QuotationPDF quotation={q} company={company} />}
                  fileName={`${q.quotationNumber}.pdf`}
                  className={cn(buttonVariants({ variant: 'outline', size: 'md' }), footBtn)}
                >
                  {({ loading }) => (
                    <>
                      {loading ? <Loader2 className="animate-spin" aria-hidden /> : <Download aria-hidden />}
                      PDF
                    </>
                  )}
                </PDFDownloadLink>

                {canEdit && q.status === 'Draft' && (
                  <>
                    <Button variant="outline" className={footBtn} onClick={() => onEdit?.(q)}>
                      <Edit3 aria-hidden /> {t('quotationDetailDrawer.actions.edit')}
                    </Button>
                    <Button className={footBtn} onClick={() => setConfirmAction('send')} disabled={sendMut.isPending}>
                      <Send aria-hidden /> {t('quotationDetailDrawer.actions.send')}
                    </Button>
                  </>
                )}

                {canEdit && q.status === 'Sent' && (
                  <>
                    <Button variant="danger" className={footBtn} onClick={() => setRejectOpen(true)} disabled={rejectMut.isPending}>
                      <XCircle aria-hidden /> {t('quotationDetailDrawer.actions.reject')}
                    </Button>
                    <Button className={footBtn} onClick={() => setConfirmAction('accept')} disabled={acceptMut.isPending}>
                      <CheckCircle2 aria-hidden /> {t('quotationDetailDrawer.actions.accept')}
                    </Button>
                  </>
                )}

                {canCreateSo && (
                  <Button
                    variant="outline"
                    className={footBtn}
                    onClick={() => navigate(`/sales-orders?fromQuotation=${encodeURIComponent(q.id)}`)}
                  >
                    <ClipboardList aria-hidden /> {t('quotationDetailDrawer.actions.createSalesOrder')}
                  </Button>
                )}

                {['Sent', 'Accepted'].includes(q.status) && can('proforma_invoice', 'edit') && (
                  <Button
                    variant="outline"
                    className={footBtn}
                    onClick={() => navigate(`/proforma-invoices?fromQuotation=${encodeURIComponent(q.id)}`)}
                  >
                    <FileText aria-hidden /> {t('quotationDetailDrawer.actions.createProforma')}
                  </Button>
                )}

                {canConvert && (
                  <Button className={footBtn} onClick={() => convertMut.mutate()} loading={convertMut.isPending}>
                    {!convertMut.isPending && <FileCheck2 aria-hidden />}
                    {t('quotationDetailDrawer.actions.convertToInvoice')}
                  </Button>
                )}
              </div>
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>

      <ConfirmDialog
        open={confirmAction === 'send'}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={t('quotationDetailDrawer.confirm.send.title')}
        description={t('quotationDetailDrawer.confirm.send.description', { number: q?.quotationNumber ?? '' })}
        confirmLabel={t('quotationDetailDrawer.confirm.send.confirm')}
        loading={sendMut.isPending}
        onConfirm={() => sendMut.mutateAsync()}
      />
      <ConfirmDialog
        open={confirmAction === 'accept'}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={t('quotationDetailDrawer.confirm.accept.title')}
        description={t('quotationDetailDrawer.confirm.accept.description')}
        confirmLabel={t('quotationDetailDrawer.confirm.accept.confirm')}
        loading={acceptMut.isPending}
        onConfirm={() => acceptMut.mutateAsync()}
      />
      <ConfirmDialog
        open={confirmAction === 'cancel'}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        tone="danger"
        title={t('quotationDetailDrawer.confirm.cancel.title')}
        description={t('quotationDetailDrawer.confirm.cancel.description')}
        confirmLabel={t('quotationDetailDrawer.confirm.cancel.confirm')}
        loading={cancelMut.isPending}
        onConfirm={() => cancelMut.mutateAsync()}
      />
      <ConfirmDialog
        open={confirmAction === 'delete'}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        tone="danger"
        title={t('quotationDetailDrawer.confirm.delete.title')}
        description={t('quotationDetailDrawer.confirm.delete.description')}
        confirmLabel={t('quotationDetailDrawer.confirm.delete.confirm')}
        loading={deleteMut.isPending}
        onConfirm={() => deleteMut.mutateAsync()}
      />
      <ConfirmDialog
        open={rejectOpen}
        onOpenChange={setRejectOpen}
        tone="danger"
        title={t('quotationDetailDrawer.confirm.reject.title')}
        description={t('quotationDetailDrawer.confirm.reject.description')}
        confirmLabel={t('quotationDetailDrawer.confirm.reject.confirm')}
        requireReason={{
          label: t('quotationDetailDrawer.confirm.reject.reasonLabel'),
          minLength: 5,
          placeholder: t('quotationDetailDrawer.confirm.reject.reasonPlaceholder'),
        }}
        loading={rejectMut.isPending}
        onConfirm={(reason) => rejectMut.mutateAsync(reason ?? '')}
      />
    </>
  );
};

export default QuotationDetailDrawer;
