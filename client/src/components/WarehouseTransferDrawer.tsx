import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { PDFDownloadLink } from '@react-pdf/renderer';
import { XCircle, FileDown, AlertTriangle, ArrowRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import api from '../lib/api';
import { formatDate, formatNumber } from '@/lib/format';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { ConfirmDialog, LoadingState, StatusBadge } from '@/components/shared';
import WarehouseTransferPDF from '../lib/pdf/WarehouseTransferPDF';
import { useCompanyPDF } from '../lib/pdf/useCompanyPDF';
import { cap } from '../lib/permissions';

interface Props {
  transferId: string | null;
  onClose: () => void;
}

function Info({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`break-words text-sm font-medium text-foreground ${mono ? 'font-mono uppercase' : ''}`}>{children}</dd>
    </div>
  );
}

const WarehouseTransferDrawer: React.FC<Props> = ({ transferId, onClose }) => {
  const { t } = useTranslation('inventory');
  const company = useCompanyPDF();
  const queryClient = useQueryClient();
  const [confirmCancel, setConfirmCancel] = useState(false);

  const canCancel = cap('doc.cancel');

  const { data: doc, isLoading } = useQuery({
    queryKey: ['stock-transfer-detail', transferId],
    queryFn: async () => {
      const res = await api.get(`/stock-transfers/${transferId}`);
      return res.data;
    },
    enabled: !!transferId,
  });

  const cancelMutation = useMutation({
    mutationFn: () => api.patch(`/stock-transfers/${transferId}/cancel`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['stock-transfers'] });
      queryClient.invalidateQueries({ queryKey: ['stock-transfer-detail', transferId] });
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      toast.success(t('warehouseTransferDrawer.toast.cancelled'));
    },
    onError: (err: any) => toast.error(err.response?.data?.error || t('warehouseTransferDrawer.toast.cancelFailed')),
  });

  const markPrintedMutation = useMutation({
    mutationFn: () => api.post(`/stock-transfers/${transferId}/mark-printed`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['stock-transfer-detail', transferId] });
    },
  });

  const status: string = doc?.status ?? 'Submitted';
  const items: any[] = doc?.items ?? [];

  const pdfDoc = doc ? (
    <WarehouseTransferPDF
      transferNumber={doc.transferNumber}
      date={doc.date}
      fromWarehouseName={doc.fromWarehouse?.name ?? '—'}
      toWarehouseName={doc.toWarehouse?.name ?? '—'}
      nomorMobil={doc.nomorMobil}
      driverName={doc.driverName}
      recipientName={doc.recipientName}
      notes={doc.notes}
      items={items.map((it: any) => ({
        code: it.item?.code ?? null,
        name: it.item?.name ?? '—',
        qty: Number(it.quantity),
        unit: it.item?.unit ?? '',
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
  ) : null;

  const pdfFileName = doc ? `${doc.transferNumber}.pdf` : 'sjg.pdf';

  const th = 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground';
  return (
    <>
      <Sheet open={!!transferId} onOpenChange={(open) => !open && onClose()}>
        <SheetContent size="lg">
          <SheetHeader>
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle>{isLoading ? t('warehouseTransferDrawer.loadingShort') : (doc?.transferNumber ?? t('warehouseTransferDrawer.titleFallback'))}</SheetTitle>
              {doc && <StatusBadge status={status} docType="stock_transfer" />}
            </div>
            <SheetDescription>{t('warehouseTransferDrawer.description')}</SheetDescription>
          </SheetHeader>

          <SheetBody className="space-y-6" role="region" aria-label={t('warehouseTransferDrawer.bodyLabel')} tabIndex={0}>
            {isLoading ? (
              <LoadingState label={t('warehouseTransferDrawer.loading')} />
            ) : !doc ? (
              <p className="py-12 text-center text-sm text-muted-foreground">{t('warehouseTransferDrawer.notFound')}</p>
            ) : (
              <>
                <section aria-labelledby="wt-route" className="rounded-lg border border-border bg-info-subtle/40 p-4">
                  <h3 id="wt-route" className="mb-3 text-xs font-semibold uppercase tracking-widest text-info-text">
                    {t('warehouseTransferDrawer.route.title')}
                  </h3>
                  <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
                    <div className="flex-1 rounded-lg border border-border bg-card p-3">
                      <p className="mb-1 text-xs uppercase tracking-widest text-muted-foreground">{t('warehouseTransferDrawer.route.from')}</p>
                      <p className="text-sm font-semibold text-foreground">{doc.fromWarehouse?.name ?? '—'}</p>
                      {doc.fromWarehouse?.location && (
                        <p className="mt-0.5 text-xs text-muted-foreground">{doc.fromWarehouse.location}</p>
                      )}
                    </div>
                    <ArrowRight className="size-6 shrink-0 self-center text-primary max-sm:rotate-90" aria-label={t('warehouseTransferDrawer.route.to')} role="img" />
                    <div className="flex-1 rounded-lg border border-border bg-card p-3">
                      <p className="mb-1 text-xs uppercase tracking-widest text-muted-foreground">{t('warehouseTransferDrawer.route.destination')}</p>
                      <p className="text-sm font-semibold text-foreground">{doc.toWarehouse?.name ?? '—'}</p>
                      {doc.toWarehouse?.location && (
                        <p className="mt-0.5 text-xs text-muted-foreground">{doc.toWarehouse.location}</p>
                      )}
                    </div>
                  </div>
                </section>

                <div className="grid gap-6 sm:grid-cols-2">
                  <section aria-labelledby="wt-ship">
                    <h3 id="wt-ship" className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                      {t('warehouseTransferDrawer.shipping.title')}
                    </h3>
                    <dl className="grid grid-cols-2 gap-3">
                      <Info label={t('warehouseTransferDrawer.shipping.date')}>{formatDate(doc.date)}</Info>
                      <Info label={t('warehouseTransferDrawer.shipping.vehicle')} mono>{doc.nomorMobil || '—'}</Info>
                      <Info label={t('warehouseTransferDrawer.shipping.driver')}>{doc.driverName || '—'}</Info>
                      <Info label={t('warehouseTransferDrawer.shipping.recipient')}>{doc.recipientName || '—'}</Info>
                    </dl>
                  </section>
                  <section aria-labelledby="wt-audit">
                    <h3 id="wt-audit" className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                      {t('warehouseTransferDrawer.audit.title')}
                    </h3>
                    <dl className="space-y-3">
                      <Info label={t('warehouseTransferDrawer.audit.createdBy')}>{doc.user?.fullName ?? '—'}</Info>
                      {doc.printedAt && <Info label={t('warehouseTransferDrawer.audit.lastPrinted')}>{formatDate(doc.printedAt)}</Info>}
                    </dl>
                  </section>
                </div>

                <section aria-labelledby="wt-items">
                  <h3 id="wt-items" className="mb-3 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                    {t('warehouseTransferDrawer.items.title', { total: items.length })}
                  </h3>
                  {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable at phone width */}
                  <div className="overflow-x-auto rounded-lg border border-border" role="region" aria-label={t('warehouseTransferDrawer.items.label')} tabIndex={0}>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-border bg-muted/50">
                          <th scope="col" className={`${th} hidden w-8 text-left sm:table-cell`}>#</th>
                          <th scope="col" className={`${th} hidden text-left sm:table-cell`}>{t('warehouseTransferDrawer.items.code')}</th>
                          <th scope="col" className={`${th} text-left`}>{t('warehouseTransferDrawer.items.name')}</th>
                          <th scope="col" className={`${th} text-right`}>{t('warehouseTransferDrawer.items.qty')}</th>
                          <th scope="col" className={`${th} hidden text-center sm:table-cell`}>{t('warehouseTransferDrawer.items.unit')}</th>
                          <th scope="col" className={`${th} hidden text-left sm:table-cell`}>{t('warehouseTransferDrawer.items.description')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((it: any, idx: number) => (
                          <tr key={it.id ?? idx} className="border-b border-border last:border-0">
                            <td className="hidden px-3 py-2.5 text-xs text-muted-foreground sm:table-cell">{idx + 1}</td>
                            <td className="hidden px-3 py-2.5 font-mono text-xs text-muted-foreground sm:table-cell">{it.item?.code ?? '—'}</td>
                            <td className="break-words px-3 py-2.5 font-medium text-foreground">
                              {it.item?.name ?? '—'}
                              {/* Phones: code and description stacked here because their columns are hidden. */}
                              <span className="block font-mono text-xs font-normal text-muted-foreground sm:hidden">{it.item?.code}</span>
                              {it.description && <span className="block text-xs font-normal text-muted-foreground sm:hidden">{it.description}</span>}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-xs font-medium tabular-nums text-foreground">
                              {formatNumber(it.quantity, { maxDecimals: 3 })}
                              <span className="font-sans font-normal text-muted-foreground sm:hidden"> {it.item?.unit ?? ''}</span>
                            </td>
                            <td className="hidden px-3 py-2.5 text-center text-xs text-muted-foreground sm:table-cell">{it.item?.unit ?? ''}</td>
                            <td className="hidden px-3 py-2.5 text-xs text-muted-foreground sm:table-cell">{it.description || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                {doc.notes && (
                  <section aria-labelledby="wt-notes">
                    <h3 id="wt-notes" className="mb-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                      {t('warehouseTransferDrawer.notes')}
                    </h3>
                    <p className="whitespace-pre-wrap text-sm text-foreground">{doc.notes}</p>
                  </section>
                )}

                {status === 'Cancelled' && (
                  <p role="status" className="flex items-start gap-2 rounded-lg bg-danger-subtle p-3 text-sm text-danger-text">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                    {t('warehouseTransferDrawer.cancelledNotice')}
                  </p>
                )}
              </>
            )}
          </SheetBody>

          {doc && (
            <SheetFooter className="flex-wrap">
              {status === 'Submitted' && canCancel && (
                <Button variant="outline" className="text-danger-text sm:mr-auto" onClick={() => setConfirmCancel(true)}>
                  <XCircle aria-hidden /> {t('warehouseTransferDrawer.cancel')}
                </Button>
              )}
              {pdfDoc && (
                <PDFDownloadLink document={pdfDoc} fileName={pdfFileName}>
                  {({ loading }) => (
                    <Button
                      variant="outline"
                      className="w-full sm:w-auto"
                      loading={loading}
                      onClick={() => {
                        if (!loading) markPrintedMutation.mutate();
                      }}
                    >
                      {!loading && <FileDown aria-hidden />}
                      {loading ? t('warehouseTransferDrawer.generating') : t('warehouseTransferDrawer.print')}
                    </Button>
                  )}
                </PDFDownloadLink>
              )}
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>

      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title={t('warehouseTransferDrawer.cancelDialog.title')}
        description={t('warehouseTransferDrawer.cancelDialog.description', { number: doc?.transferNumber ?? '' })}
        confirmLabel={t('warehouseTransferDrawer.cancelDialog.confirm')}
        tone="danger"
        onConfirm={() => {
          cancelMutation.mutate();
        }}
      />
    </>
  );
};

export default WarehouseTransferDrawer;
