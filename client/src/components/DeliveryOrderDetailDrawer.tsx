import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import {
  Truck,
  User,
  Calendar,
  Package,
  XCircle,
  FileText,
  ExternalLink,
  AlertTriangle,
  Pencil,
} from 'lucide-react';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { formatDate, LOCALE } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { ConfirmDialog, LoadError, LoadingState } from '@/components/shared';
import {
  TableRegion,
} from '@/components/sales-a/overlay-parts';
import AttachmentUpload from './AttachmentUpload';
import AttachmentPreview from './AttachmentPreview';
import PDFDownloadButton from './PDFDownloadButton';
import { useCompanyPDF } from '../lib/pdf/useCompanyPDF';
import DeliveryOrderModal from './DeliveryOrderModal';
import { DeliveryOrderStatusBadge } from './DeliveryOrderStatusBadge';
import SalesReturnModal from './SalesReturnModal';
import { CloseRestDialog } from './delivery/RestDialogs';
import { DeliveryPricesDialog } from './delivery/DeliveryPricesDialog';
import { DeliveryRestPanel } from './delivery/DeliveryRestPanel';
import type { DeliveryRest } from './delivery/deliveryRest';
import { canBill, canCancelNote, canEditNote, canReturnNote, isReleased, isSale, type NoteType } from './deliveryOrderBilling';
import { can, cap } from '@/lib/permissions';
import { usePendingApproval } from '@/hooks/usePendingApproval';

interface Props {
  doId: string | null;
  onClose: () => void;
}

const DeliveryOrderDetailDrawer: React.FC<Props> = ({ doId, onClose }) => {
  const { t } = useTranslation(['sales', 'delivery']);
  const company = useCompanyPDF();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [confirmCancel, setConfirmCancel] = useState(false);

  const isAdmin = cap('doc.cancel');
  const canEdit = can('delivery_order', 'edit');
  const canViewInvoice = can('sales_invoice', 'view');
  const [editOpen, setEditOpen] = useState(false);
  const [dialog, setDialog] = useState<'prices' | 'close' | 'return' | null>(null);
  const restWaits = usePendingApproval('DeliveryOrderCloseRemainder', doId) !== null;

  const { data: doc, isLoading, error, refetch } = useQuery({
    queryKey: ['delivery-order-detail', doId],
    queryFn: async () => {
      const res = await api.get(`/delivery-orders/${doId}`);
      return res.data.data ?? res.data;
    },
    enabled: !!doId,
  });

  const cancelMutation = useMutation({
    mutationFn: () => api.post(`/delivery-orders/${doId}/cancel`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['delivery-orders'] });
      queryClient.invalidateQueries({ queryKey: ['delivery-order-detail', doId] });
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-movements'] });
      toast.success(t('deliveryOrderDetailDrawer.toast.cancelled'));
    },
    onError: (err: any) => toast.error(err.response?.data?.error || t('deliveryOrderDetailDrawer.errors.cancel')),
  });

  if (!doId) return null;

  const rawStatus: string = doc?.status ?? 'Submitted';
  const customer = doc?.customer ?? doc?.party ?? null;
  const items: any[] = doc?.items ?? [];
  const invoiceRef = doc?.salesInvoice ?? doc?.invoice ?? null;
  const invoices: { id: string; invoiceNumber: string }[] = doc?.invoices?.length ? doc.invoices : invoiceRef ? [invoiceRef] : [];
  const showBilled = items.some((it) => Number(it.qtyInvoiced ?? 0) > 0);
  const canCancel = !!doc && canCancelNote(doc);
  const rest: DeliveryRest | null = doc?.rest ?? null;
  const billable = !!doc && canBill(doc);
  const status: string = rawStatus === 'Submitted' && doc?.billingStatus === 'Billed' ? 'Invoiced' : rawStatus;

  const buildPdf = async () => {
    const { default: DeliveryOrderPDF } = await import('../lib/pdf/DeliveryOrderPDF');
    return (
      <DeliveryOrderPDF
        doNumber={doc.doNumber}
        date={doc.date}
        status={status}
        customer={{
          name: customer?.name ?? '—',
          address: customer?.address ?? null,
          phone: customer?.phone ?? null,
        }}
        poRef={doc.salesOrder?.customerRefNo ?? null}
        soNumber={doc.salesOrder?.soNumber ?? null}
        nomorMobil={doc.nomorMobil}
        driverName={doc.driverName}
        recipientName={doc.recipientName}
        notes={doc.notes}
        items={items.map((it: any) => ({
          code: it.inventoryItem?.code ?? null,
          name: it.itemName,
          qty: Number(it.quantity),
          unit: it.unit,
          description: it.description,
        }))}
        company={{
          name: company.name,
          address: company.address,
          phone: company.phone,
          email: company.email,
          taxId: company.taxId,
          logoUrl: company.logoUrl,
        }}
      />
    );
  };

  const pdfFileName = doc ? `${doc.doNumber}.pdf` : 'surat-jalan.pdf';

  const handleBuatInvoice = () => {
    if (!doc?.id) return;
    // Deep-link ke Invoice Penjualan: auto-buka modal & prefill dari DO ini.
    navigate(`/sales?fromDO=${doc.id}&party=${doc.partyId}`);
    onClose();
  };

  const handleLihatInvoice = (invoiceId: string) => {
    // Sales invoices page reads ?invoice=<id> to auto-open the drawer.
    navigate(`/sales?invoice=${invoiceId}`);
    onClose();
  };

  const sectionTitle = 'mb-2 flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground';
  const footBtn = 'max-sm:h-11';

  return (
    <>
      <Sheet open onOpenChange={(open) => !open && onClose()}>
        <SheetContent size="md" className="sm:max-w-2xl">
          <SheetHeader>
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle className="flex items-center gap-2">
                <Truck className="size-5 text-primary" aria-hidden />
                {isLoading ? t('deliveryOrderDetailDrawer.loading') : doc?.doNumber ?? t('deliveryOrderDetailDrawer.docType')}
              </SheetTitle>
              {doc && <DeliveryOrderStatusBadge note={doc} />}
            </div>
            <SheetDescription>{t('deliveryOrderDetailDrawer.docType')}</SheetDescription>
          </SheetHeader>

          <SheetBody className="px-0 py-0">
            {isLoading || !doId ? (
              <LoadingState label={t('deliveryOrderDetailDrawer.loadingDoc')} />
            ) : !doc ? (
              <LoadError error={error} onRetry={() => void refetch()} notFound={{ title: t('deliveryOrderDetailDrawer.notFound') }} />
            ) : (
              <>
                <div className="grid grid-cols-1 gap-6 border-b border-border px-6 py-5 sm:grid-cols-2">
                  <div>
                    <h3 className={sectionTitle}><User size={10} aria-hidden /> {t('deliveryOrderDetailDrawer.customer')}</h3>
                    <p className="text-sm font-semibold text-foreground">{customer?.name ?? '—'}</p>
                    {customer?.phone && <p className="mt-0.5 text-xs text-muted-foreground">{customer.phone}</p>}
                    {customer?.address && <p className="mt-0.5 text-xs text-muted-foreground">{customer.address}</p>}
                  </div>

                  <div>
                    <h3 className={sectionTitle}><Calendar size={10} aria-hidden /> {t('deliveryOrderDetailDrawer.shippingInfo')}</h3>
                    <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {!isSale(doc) && (
                        <div className="sm:col-span-2">
                          <dt className="text-xs text-muted-foreground">{t('delivery:type.label')}</dt>
                          <dd className="text-xs font-medium text-foreground">{t(`delivery:types.${doc.noteType as NoteType}`)}</dd>
                        </div>
                      )}
                      <div>
                        <dt className="text-xs text-muted-foreground">{t('deliveryOrderDetailDrawer.fields.date')}</dt>
                        <dd className="text-xs font-medium text-foreground">{formatDate(doc.date)}</dd>
                      </div>
                      {doc.salesOrder && (
                        <>
                          <div>
                            <dt className="text-xs text-muted-foreground">{t('deliveryOrderDetailDrawer.fields.customerPo')}</dt>
                            <dd className="font-mono text-xs font-medium text-foreground">{doc.salesOrder.customerRefNo?.trim() || '—'}</dd>
                          </div>
                          <div>
                            <dt className="text-xs text-muted-foreground">{t('deliveryOrderDetailDrawer.fields.soNumber')}</dt>
                            <dd className="font-mono text-xs font-medium text-foreground">{doc.salesOrder.soNumber}</dd>
                          </div>
                        </>
                      )}
                      <div>
                        <dt className="text-xs text-muted-foreground">{t('deliveryOrderDetailDrawer.fields.vehicle')}</dt>
                        <dd className="font-mono text-xs font-medium uppercase text-foreground">{doc.nomorMobil || '—'}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted-foreground">{t('deliveryOrderDetailDrawer.fields.driver')}</dt>
                        <dd className="text-xs font-medium text-foreground">{doc.driverName || '—'}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted-foreground">{t('deliveryOrderDetailDrawer.fields.recipient')}</dt>
                        <dd className="text-xs font-medium text-foreground">{doc.recipientName || '—'}</dd>
                      </div>
                      <div className="sm:col-span-2">
                        <dt className="text-xs text-muted-foreground">{t('deliveryOrderDetailDrawer.fields.createdBy')}</dt>
                        <dd className="text-xs font-medium text-foreground">{doc.user?.fullName ?? doc.createdBy ?? '—'}</dd>
                      </div>
                    </dl>
                  </div>
                </div>

                {invoices.length > 0 && (
                  <div className="border-b border-border bg-success-subtle/40 px-6 py-3">
                    <p className="flex items-center gap-2 text-xs text-muted-foreground">
                      <FileText size={14} className="text-success-text" aria-hidden />
                      {t('delivery:billing.invoicedVia', { count: invoices.length })}
                    </p>
                    <ul>
                      {invoices.map((inv) => (
                        <li key={inv.id} className="flex items-center justify-between gap-2 pl-6">
                          <span className="font-mono text-sm font-medium text-success-text">{inv.invoiceNumber}</span>
                          {canViewInvoice && (
                            <Button variant="link" size="sm" className="max-sm:h-11" onClick={() => handleLihatInvoice(inv.id)}>
                              {t('deliveryOrderDetailDrawer.viewInvoice')} <ExternalLink aria-hidden />
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="border-b border-border px-6 py-4">
                  <h3 className={sectionTitle}><Package size={10} aria-hidden /> {t('deliveryOrderDetailDrawer.items.title', { count: items.length })}</h3>
                  <TableRegion label={t('deliveryOrderDetailDrawer.items.tableLabel')}>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-border bg-muted/50 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <th scope="col" className="w-8 px-3 py-2.5 text-left max-sm:hidden">#</th>
                          <th scope="col" className="w-20 px-3 py-2.5 text-left max-sm:hidden">{t('deliveryOrderDetailDrawer.columns.code')}</th>
                          <th scope="col" className="px-3 py-2.5 text-left">{t('deliveryOrderDetailDrawer.columns.name')}</th>
                          <th scope="col" className="px-3 py-2.5 text-left max-sm:hidden">{t('deliveryOrderDetailDrawer.columns.warehouse')}</th>
                          <th scope="col" className="w-20 px-3 py-2.5 text-right">{t('deliveryOrderDetailDrawer.columns.qty')}</th>
                          <th scope="col" className="w-16 px-3 py-2.5 text-center max-sm:hidden">{t('deliveryOrderDetailDrawer.columns.unit')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((it: any, idx: number) => (
                          <tr key={it.id ?? idx} className={cn('border-b border-border last:border-0', idx % 2 === 1 && 'bg-muted/30')}>
                            <td className="px-3 py-2.5 text-center text-xs text-muted-foreground max-sm:hidden">{idx + 1}</td>
                            <td className="px-3 py-2.5 font-mono text-xs text-muted-foreground max-sm:hidden">{it.inventoryItem?.code ?? '—'}</td>
                            <td className="px-3 py-2.5">
                              <p className="break-words text-sm font-medium text-foreground">{it.itemName}</p>
                              <p className="text-xs text-muted-foreground sm:hidden">
                                {[it.inventoryItem?.code, it.warehouse?.name].filter(Boolean).join(' · ')}
                              </p>
                              {it.description && <p className="text-xs text-muted-foreground">{it.description}</p>}
                            </td>
                            <td className="px-3 py-2.5 text-xs text-muted-foreground max-sm:hidden">{it.warehouse?.name ?? '—'}</td>
                            <td className="px-3 py-2.5 text-right text-xs font-medium tabular-nums text-foreground">
                              {Number(it.quantity).toLocaleString(LOCALE, { maximumFractionDigits: 3 })}
                              <span className="sm:hidden"> {it.unit}</span>
                              {showBilled && (
                                <p className="whitespace-nowrap font-normal text-muted-foreground">
                                  {t('delivery:detail.billedQty')} {Number(it.qtyInvoiced ?? 0).toLocaleString(LOCALE, { maximumFractionDigits: 3 })}
                                </p>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-center text-xs text-muted-foreground max-sm:hidden">{it.unit}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableRegion>
                </div>

                {rest && <DeliveryRestPanel noteId={doc.id} rest={rest} items={items} canChange={canEdit && !restWaits} />}

                <div className="px-6 py-4">
                  <h3 className={sectionTitle}>{t('deliveryOrderDetailDrawer.notes')}</h3>
                  <p className="whitespace-pre-wrap text-sm text-foreground">
                    {doc.notes || <span className="italic text-muted-foreground">{t('deliveryOrderDetailDrawer.noNotes')}</span>}
                  </p>
                </div>

                {/* Attachments — bukti jembatan timbang / foto kendaraan / dll */}
                <div className="border-t border-border px-6 py-4">
                  <h3 className={sectionTitle}>{t('deliveryOrderDetailDrawer.attachments')}</h3>
                  <AttachmentPreview referenceType="delivery_order" referenceId={doc.id} />
                  {status !== 'Cancelled' && (
                    <div className="mt-2">
                      <AttachmentUpload referenceType="delivery_order" referenceId={doc.id} />
                    </div>
                  )}
                </div>

                {isReleased(doc) && (
                  <div role="status" className="mx-6 mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-subtle p-3 text-xs text-warning-text">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
                    <span>{t('delivery:detail.releasedNotice')}</span>
                  </div>
                )}

                {status === 'Cancelled' && (
                  <div role="status" className="mx-6 mb-4 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-subtle p-3 text-xs text-danger-text">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
                    <span>{t('deliveryOrderDetailDrawer.cancelledNotice')}</span>
                  </div>
                )}
              </>
            )}
          </SheetBody>

          {doc && (
            <SheetFooter className="flex-wrap sm:justify-between">
              <div className="flex flex-col-reverse gap-2 sm:flex-row">
                {canCancel && canEdit && isAdmin && (
                  <Button
                    variant="ghost"
                    className={cn('text-danger-text', footBtn)}
                    onClick={() => setConfirmCancel(true)}
                    title={t('deliveryOrderDetailDrawer.cancelTitle')}
                  >
                    <XCircle aria-hidden /> {t('deliveryOrderDetailDrawer.cancel')}
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-row sm:flex-wrap [&>*:only-child]:col-span-2">
                {doc && (
                  <PDFDownloadButton
                    build={buildPdf}
                    fileName={pdfFileName}
                    className={footBtn}
                    label={t('deliveryOrderDetailDrawer.printPdf')}
                    busyLabel={t('deliveryOrderDetailDrawer.generating')}
                  />
                )}

                {rawStatus === 'Submitted' && (
                  <>
                    {/* A full edit reverses the posted movements, so the server also requires doc.cancel. */}
                    {canEditNote(doc) && canEdit && isAdmin && (
                      <Button
                        variant="outline"
                        className={footBtn}
                        onClick={() => setEditOpen(true)}
                        title={t('deliveryOrderDetailDrawer.editTitle')}
                      >
                        <Pencil aria-hidden /> {t('deliveryOrderDetailDrawer.edit')}
                      </Button>
                    )}
                    {billable && canEdit && items.some((it) => !it.salesOrderItemId) && (
                      <Button variant="outline" className={footBtn} onClick={() => setDialog('prices')}>{t('delivery:prices.action')}</Button>
                    )}
                    {billable && canEdit && rest && rest.lines.length > 0 && (
                      <Button variant="outline" className={footBtn} disabled={restWaits} onClick={() => setDialog('close')}>
                        {t(restWaits ? 'delivery:rest.close.waiting' : 'delivery:rest.close.action')}
                      </Button>
                    )}
                    {canReturnNote(doc) && can('sales_return', 'edit') && (
                      <Button variant="outline" className={footBtn} onClick={() => setDialog('return')}>{t('delivery:return.action')}</Button>
                    )}
                    {billable && can('sales_invoice', 'edit') && (
                      <Button className={footBtn} onClick={handleBuatInvoice}>{t(doc.billingStatus === 'Partial' ? 'delivery:rest.bill' : 'deliveryOrderDetailDrawer.createInvoice')}</Button>
                    )}
                  </>
                )}

                {invoices.length === 1 && canViewInvoice && (
                  <Button variant={status === 'Invoiced' ? 'default' : 'outline'} className={footBtn} onClick={() => handleLihatInvoice(invoices[0]!.id)}>
                    <ExternalLink aria-hidden /> {t('deliveryOrderDetailDrawer.viewInvoice')}
                  </Button>
                )}
              </div>
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>

      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        tone="danger"
        title={t('deliveryOrderDetailDrawer.confirmCancel.title')}
        description={t('deliveryOrderDetailDrawer.confirmCancel.description', { number: doc?.doNumber ?? '' })}
        confirmLabel={t('deliveryOrderDetailDrawer.confirmCancel.confirm')}
        loading={cancelMutation.isPending}
        onConfirm={() => cancelMutation.mutateAsync()}
      />

      {dialog === 'prices' && doc && <DeliveryPricesDialog noteId={doc.id} doNumber={doc.doNumber} noteDate={doc.date} items={items} onClose={() => setDialog(null)} />}
      {dialog === 'close' && doc && rest && <CloseRestDialog noteId={doc.id} doNumber={doc.doNumber} rest={rest} items={items} onClose={() => setDialog(null)} />}

      {dialog === 'return' && doc && <SalesReturnModal open prefillDeliveryOrderId={doc.id} onClose={() => setDialog(null)} />}

      {editOpen && doc && (
        <DeliveryOrderModal
          onClose={() => setEditOpen(false)}
          editDO={{
            id: doc.id,
            doNumber: doc.doNumber,
            date: doc.date,
            noteType: doc.noteType,
            partyId: doc.partyId ?? customer?.id ?? '',
            nomorMobil: doc.nomorMobil ?? null,
            driverName: doc.driverName ?? null,
            recipientName: doc.recipientName ?? null,
            notes: doc.notes ?? null,
            salesOrderId: doc.salesOrderId ?? null,
            items: items.map((it: any) => ({
              id: it.id,
              inventoryItemId: it.inventoryItemId ?? null,
              warehouseId: it.warehouseId ?? null,
              itemName: it.itemName,
              quantity: Number(it.quantity),
              unit: it.unit,
              description: it.description ?? null,
              salesOrderItemId: it.salesOrderItemId ?? null,
              salesOrderUnit: it.salesOrderItem?.unit ?? null,
              price: it.price ?? null,
              priceDiscount: it.priceDiscount ?? null,
              priceTaxPct: it.priceTaxPct ?? null,
            })),
          }}
        />
      )}
    </>
  );
};

export default DeliveryOrderDetailDrawer;
