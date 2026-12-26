import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Ban, Banknote, Download, FileDown, Package, Pencil, Save, Wallet } from 'lucide-react';
import { cn } from '@/lib/utils';
import { discardChangesThen } from '@/lib/unsavedChanges';
import api from '@/lib/api';
import { useTranslation } from 'react-i18next';
import { formatRupiah, LOCALE } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDialog, LoadError, LoadingState, withValidDates } from '@/components/shared';
import { can, cap } from '@/lib/permissions';
import { useCompanyPDF } from '../lib/pdf/useCompanyPDF';
import { toastDownloadError } from '@/lib/downloadError';
import { renderPdfBlob } from '../lib/pdf/renderPdf';
import type { AttachmentRef } from '../lib/pdf/mergePdfWithAttachments';
import { computeDeductions } from '../lib/invoiceDeductions';
import { NO_INVOICE_TAX, type InvoiceTaxSummary } from '../lib/invoiceTax';
import { isBefore, unusualDates } from '@/lib/unusual-dates';
import { isDayTerm, termForDueDate } from '@/lib/payment-terms';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { usePendingApproval } from '@/hooks/usePendingApproval';
import { PendingApprovalBadge, PendingApprovalNotice } from './approvals/PendingApprovalNotice';
import PaymentModal from './PaymentModal';
import ApplyDepositModal from './ApplyDepositModal';
import ApplyCustomerDepositModal from './ApplyCustomerDepositModal';
import DeliveryOrderFromInvoiceModal from './DeliveryOrderFromInvoiceModal';
import { ThreeWayMatchPanel } from './purchase/ThreeWayMatchPanel';
import { deriveInvoicePdfArgs, invoiceReturns } from './invoice-detail/deriveInvoicePdfArgs';
import PDFDownloadButton from './PDFDownloadButton';
import { InvoiceStatusProgress } from './invoice-detail/InvoiceStatusProgress';
import { InvoiceInfoGrid } from './invoice-detail/InvoiceInfoGrid';
import { InvoiceItemsSection } from './invoice-detail/InvoiceItemsSection';
import {
  InvoiceAttachmentsSection,
  type InvoiceAttachment,
  type PaymentAttachmentRef,
} from './invoice-detail/InvoiceAttachmentsSection';
import { InvoiceSummary } from './invoice-detail/InvoiceSummary';
import { InvoiceMarginAnalysis } from './invoice-detail/InvoiceMarginAnalysis';
import { InvoicePaymentTimeline, type PaymentTimelineEntry } from './invoice-detail/InvoicePaymentTimeline';
import { InvoiceRevisePriceDialog } from './invoice-detail/InvoiceRevisePriceDialog';
import { InvoiceRevisionHistory } from './invoice-detail/InvoiceRevisionHistory';
import { InvoiceLandedAllocations } from './invoice-detail/InvoiceLandedAllocations';
import { InvoiceFixedAssets } from './invoice-detail/InvoiceFixedAssets';
import { InvoiceArAdjustments } from './invoice-detail/InvoiceArAdjustments';
import { useArAdjustments } from './invoice-detail/useArAdjustments';
import { useInvoiceRevise } from './invoice-detail/useInvoiceRevise';
import { businessDay } from './fixed-assets/disposal';
import { applyErrorHintKey } from '@/lib/depositApplyDate';

interface Props {
  type: 'sales' | 'purchase';
  invoiceId: string | null;
  onClose: () => void;
  /**
   * Called when user wants to "edit lengkap" a purchase invoice.
   * Parent should: cancel the invoice, then open PurchaseInvoiceModal with prefill.
   */
  onEditFull?: (invoice: any) => void;
}

/** Stable empty line list while the invoice loads (the revise hook memoizes on it). */
const NO_ITEMS: never[] = [];

const InvoiceDetailDrawer: React.FC<Props> = ({ type, invoiceId, onClose, onEditFull }) => {
  const { t } = useTranslation('sales');
  const company = useCompanyPDF();
  const queryClient = useQueryClient();
  const questions = useSaveQuestions();
  const isSales = type === 'sales';
  const [isApplyDepositOpen, setIsApplyDepositOpen] = useState(false);
  const [isApplyCustomerDepositOpen, setIsApplyCustomerDepositOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  // Purchase only: set when the cancel failed for insufficient stock (a legacy invoice whose own
  // stock was used); inventory.negative_stock may force it with a reason.
  const [forceCancelMessage, setForceCancelMessage] = useState<string | null>(null);
  // The server refuses the forced cancel without this capability (Admin by default).
  const canForceNegative = cap('inventory.negative_stock');
  const [cancelDepositAppId, setCancelDepositAppId] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editNotes, setEditNotes] = useState('');
  const [editDueDate, setEditDueDate] = useState('');
  const [editTerms, setEditTerms] = useState('');
  const [createDOOpen, setCreateDOOpen] = useState(false);
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [isMerging, setIsMerging] = useState(false);
  const endpoint = isSales ? '/sales/invoices' : '/purchase/invoices';
  const pendingRevise = usePendingApproval('PurchaseInvoiceRevisePrice', isSales ? null : invoiceId);
  const pendingClose = usePendingApproval('SalesInvoiceCloseRemainder', isSales ? invoiceId : null);
  const canHaveAttachments = type === 'purchase' || type === 'sales';

  const { data: invoice, isLoading, error, refetch } = useQuery({
    queryKey: [type === 'sales' ? 'sales-invoice-detail' : 'purchase-invoice-detail', invoiceId],
    queryFn: async () => {
      const res = await api.get(`${endpoint}/${invoiceId}`);
      return res.data;
    },
    enabled: !!invoiceId,
  });

  const cancelMutation = useMutation({
    mutationFn: (override?: { allowNegativeStock: boolean; negativeStockReason: string }) =>
      api.post(`${endpoint}/${invoiceId}/cancel`, override ?? {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [isSales ? 'sales-invoices' : 'purchase-invoices'] });
      queryClient.invalidateQueries({ queryKey: [isSales ? 'sales-invoice-detail' : 'purchase-invoice-detail', invoiceId] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      // Cancelling a sales invoice releases its DO link, so refresh the pending DO list.
      if (isSales) {
        queryClient.invalidateQueries({ queryKey: ['delivery-orders'] });
        queryClient.invalidateQueries({ queryKey: ['delivery-orders-pending'] });
      } else {
        // Mirror untuk STT/GR (purchase side)
        queryClient.invalidateQueries({ queryKey: ['stt-pending'] });
        queryClient.invalidateQueries({ queryKey: ['goods-receipts'] });
      }
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-aging-summary'] });
      // Cancel bisa reverse stock + COGS JV — refresh stok list & ledger.
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-movements'] });
      queryClient.invalidateQueries({ queryKey: ['journals'] });
      // Allocations released → refresh payment list & customer/vendor deposits
      queryClient.invalidateQueries({ queryKey: ['payments'] });
      toast.success(t('invoiceDetailDrawer.toast.cancelled'));
    },
    onError: (err: any, override) => {
      const msg = err.response?.data?.error || t('invoiceDetailDrawer.toast.cancelFailed');
      if (!isSales && !override && err.response?.data?.code === 'STOCK_INSUFFICIENT' && canForceNegative) {
        setConfirmCancel(false);
        setForceCancelMessage(msg);
        return;
      }
      toast.error(msg);
    },
  });

  const cancelDepositAppMutation = useMutation({
    mutationFn: (appId: string) => {
      const cancelEndpoint = isSales ? '/customer-deposits/apply' : '/vendor-deposits/apply';
      return api.post(`${cancelEndpoint}/${appId}/cancel`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [isSales ? 'sales-invoice-detail' : 'purchase-invoice-detail', invoiceId] });
      queryClient.invalidateQueries({ queryKey: [isSales ? 'sales-invoices' : 'purchase-invoices'] });
      queryClient.invalidateQueries({ queryKey: [isSales ? 'customer-deposits' : 'vendor-deposits'] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      toast.success(t('invoiceDetailDrawer.toast.depositAppCancelled'));
    },
    onError: (err: any) => {
      const message: string = err.response?.data?.error || t('invoiceDetailDrawer.toast.depositAppCancelFailed');
      // A cancel posts on the application's own date, so only the period codes can come back.
      const hint = applyErrorHintKey(err.response?.data?.code);
      const periodHint = hint === 'periodClosed' || hint === 'periodLocked' ? hint : null;
      toast.error(periodHint ? `${message} ${t(`invoiceDetailDrawer.depositAppErrorHints.${periodHint}`)}` : message);
    },
  });

  const arAdjustments = useArAdjustments(isSales ? invoiceId : null);

  const editMutation = useMutation({
    mutationFn: (data: { notes: string; dueDate: string | null; terms: string | null }) =>
      api.put(`${endpoint}/${invoiceId}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [isSales ? 'sales-invoice-detail' : 'purchase-invoice-detail', invoiceId] });
      queryClient.invalidateQueries({ queryKey: [isSales ? 'sales-invoices' : 'purchase-invoices'] });
      toast.success(t('invoiceDetailDrawer.toast.updated'));
      setIsEditing(false);
    },
    onError: (err: any) => toast.error(err.response?.data?.error || t('invoiceDetailDrawer.toast.updateFailed')),
  });

  const attachmentRefType = isSales ? 'sales_invoice' : 'purchase_invoice';
  const { data: attachments = [] } = useQuery({
    queryKey: ['invoice-attachments', attachmentRefType, invoiceId],
    queryFn: async () => {
      const res = await api.get(`/attachments/${attachmentRefType}/${invoiceId}`);
      return res.data as InvoiceAttachment[];
    },
    enabled: !!invoiceId && canHaveAttachments,
  });

  const uploadAttachmentMutation = useMutation({
    mutationFn: async (files: File[]) => {
      const fd = new FormData();
      fd.append('referenceType', attachmentRefType);
      fd.append('referenceId', invoiceId!);
      for (const f of files) fd.append('files', f);
      await api.post('/attachments/upload', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoice-attachments', attachmentRefType, invoiceId] });
      toast.success(t('invoiceDetailDrawer.toast.attachmentUploaded'));
    },
    onError: (err: any) => toast.error(err.response?.data?.error || t('invoiceDetailDrawer.toast.attachmentUploadFailed')),
  });

  const deleteAttachmentMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/attachments/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoice-attachments', attachmentRefType, invoiceId] });
      queryClient.invalidateQueries({ queryKey: ['invoice-related-attachments', type, invoiceId] });
      toast.success(t('invoiceDetailDrawer.toast.attachmentDeleted'));
    },
    onError: (err: any) => toast.error(err.response?.data?.error || t('invoiceDetailDrawer.toast.attachmentDeleteFailed')),
  });

  // Payment attachments linked to this invoice via payment_allocations or deposit applications.
  // Read-only here — users manage these from the Payments module.
  const { data: relatedAttachments } = useQuery({
    queryKey: ['invoice-related-attachments', type, invoiceId],
    queryFn: async () => {
      const res = await api.get(`/attachments/invoice/${type}/${invoiceId}/related`);
      return res.data as { invoice: unknown[]; payments: PaymentAttachmentRef[] };
    },
    enabled: !!invoiceId && canHaveAttachments,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const paymentAttachments = relatedAttachments?.payments ?? [];

  const revise = useInvoiceRevise(isSales ? null : invoiceId, invoice?.items ?? NO_ITEMS);

  if (!invoiceId) return null;

  const party = isSales ? invoice?.customer : invoice?.supplier;
  const partyLabel = isSales ? t('invoiceDetailDrawer.party.customer') : t('invoiceDetailDrawer.party.supplier');
  const outstanding = Number(invoice?.outstanding ?? 0);
  const grandTotal = Number(invoice?.grandTotal ?? 0);
  // Rincian pembayaran PDF + angka turunan: satu sumber dengan render server (deriveInvoicePdfArgs).
  const { paymentBreakdown, paidFromDeposit, paidFromCash, paidFromReturns, returnNumbers, paidFromAdjustment, partyDepositBalance } = deriveInvoicePdfArgs(type, invoice);
  // Money only: a return or a closed remainder (receivable adjustment) settles without a payment.
  const paidAmount = paidFromCash + paidFromDeposit;
  const paidPct = grandTotal > 0 ? Math.round((paidAmount / grandTotal) * 100) : 0;

  const items = invoice?.items ?? [];
  const taxSummary: InvoiceTaxSummary = invoice?.taxSummary ?? NO_INVOICE_TAX;
  // Sum quantity per unit. For purchase invoices, prefer timbanganDiterima
  // (received weight) when present, else fall back to quantity.
  const totalQtyByUnit: Record<string, number> = {};
  for (const i of items as any[]) {
    const q = Number(i.timbanganDiterima ?? i.quantity ?? 0);
    if (q <= 0) continue;
    const u = i.unit || 'Pcs';
    totalQtyByUnit[u] = (totalQtyByUnit[u] ?? 0) + q;
  }
  const totalQtyLabel = Object.entries(totalQtyByUnit)
    .map(([u, q]) => `${(q as number).toLocaleString(LOCALE, { maximumFractionDigits: 3 })} ${u}`)
    .join(' · ');
  const taxPct = Number(invoice?.taxPct ?? 0);
  const hasPerItemPph = items.some((i: any) => Number(i.pphPct ?? 0) > 0);
  const potongan = Number(invoice?.potongan ?? 0);
  const biayaLain = Number(invoice?.biayaLain ?? 0);
  const allocations = invoice?.paymentAllocations ?? [];
  const depositApplications = invoice?.depositApplications ?? [];

  // Linimasa gabungan Tunai/Bank + Uang Muka, terurut tanggal — termasuk yang
  // dibatalkan (ditampilkan pudar + coret) supaya kronologi revisi pembayaran
  // (mis. UM dibatalkan lalu diganti di tanggal lain) terlihat jelas, bukan
  // hilang begitu saja dari riwayat.
  const paymentTimeline: PaymentTimelineEntry[] = [
    ...allocations.map((a: any) => ({
      // A Supplier credit from a price revision is not a cash payment (server: isRevisionCredit).
      kind: a.isRevisionCredit ? 'credit' as const : 'cash' as const,
      id: a.id,
      label: a.payment?.paymentNumber,
      date: a.payment?.date,
      amount: a.allocatedAmount,
      isCancelled: a.payment?.status === 'Cancelled',
    })),
    ...depositApplications.map((a: any) => ({
      kind: 'deposit' as const,
      id: a.id,
      label: a.depositPayment?.paymentNumber,
      date: a.appliedAt ?? a.depositPayment?.date,
      amount: a.appliedAmount,
      isCancelled: a.isCancelled,
      raw: a,
    })),
    ...invoiceReturns(type, invoice).map((r) => ({
      kind: 'return' as const,
      id: r.id,
      label: r.number,
      date: r.date,
      amount: r.amount,
      isCancelled: r.isCancelled,
    })),
  ].sort((x, y) => new Date(x.date).getTime() - new Date(y.date).getTime());

  // Derive potongan/komisi from non-cash payment splits.
  // Doesn't change GL — purely a display layer over what's already booked.
  const deductions = computeDeductions(allocations);
  const netAfterDeductions = grandTotal - deductions.total;

  const isOverdue = invoice?.dueDate && new Date(invoice.dueDate) < new Date() && outstanding > 0;
  // Invoice and deposit-application cancels need the doc.cancel capability (server: requireCap).
  const canCancelDocs = cap('doc.cancel');
  const canEditModule = can(isSales ? 'sales_invoice' : 'purchase_invoice', 'edit');
  const canUseDeposit = can(isSales ? 'customer_deposit' : 'vendor_deposit', 'edit');
  const canCancel = canEditModule && canCancelDocs && invoice && invoice.status !== 'Cancelled' && (invoice.status !== 'Paid' || grandTotal === 0); // invoice Rp 0 (sumbangan) auto-Paid tapi tetap boleh dibatalkan
  const canReceive = isSales && can('payment', 'edit') && outstanding > 0 && !['Draft', 'Cancelled'].includes(invoice?.status);
  const canEdit = canEditModule && invoice && invoice.status !== 'Cancelled';

  const savedNotes: string = invoice?.notes ?? '';
  const savedDueDate = invoice?.dueDate ? new Date(invoice.dueDate).toISOString().split('T')[0] : '';
  const savedTerms: string = invoice?.terms ?? '';
  const startEditing = () => {
    setEditNotes(savedNotes);
    setEditDueDate(savedDueDate);
    setEditTerms(savedTerms);
    setIsEditing(true);
  };
  const editChanged = editNotes !== savedNotes || editDueDate !== savedDueDate || editTerms !== savedTerms;

  const invoiceDay = String(invoice?.date ?? '').slice(0, 10);
  // Only a changed due date is checked, as on the server: an old wrong one does not stop another edit.
  const dueChanged = editDueDate !== savedDueDate;
  const dueBeforeInvoice = dueChanged && isBefore(editDueDate, invoiceDay);
  /** A term in days follows the due date, so the Invoice never prints another term than it has. */
  const changeDueDate = (date: string) => {
    setEditDueDate(date);
    const term = isDayTerm(editTerms) ? termForDueDate(invoiceDay, date) : null;
    if (term) setEditTerms(term);
  };

  const askAndSaveEdit = () =>
    questions.ask(dueChanged ? unusualDates([{ label: t('invoiceInfoGrid.dueDate'), value: editDueDate, kind: 'due', from: invoiceDay }]) : [], saveEdit);

  const saveEdit = () => {
    editMutation.mutate({
      notes: editNotes,
      // null clears the field; undefined would keep the stored value
      dueDate: editDueDate || null,
      terms: editTerms.trim() || null,
    });
  };

  const buildPdf = async () => {
    const { buildInvoicePdf } = await import('./invoice-detail/buildInvoicePdf');
    return buildInvoicePdf({
      type, invoice, party, items, company, outstanding,
      paidFromCash, paidFromDeposit, paidFromReturns, returnNumbers, paidFromAdjustment, partyDepositBalance, paymentBreakdown,
    });
  };

  // Client-side merge: render invoice PDF, then append each attachment.
  // Called from "Unduh PDF + Lampiran" button in header.
  const downloadMergedPdf = async () => {
    if (!invoice) return;
    try {
      setIsMerging(true);
      const invoiceBlob = await renderPdfBlob(buildPdf);
      const { mergeInvoicePdfWithAttachments } = await import('../lib/pdf/mergePdfWithAttachments');
      // Include invoice's own attachments + any payment attachments linked to this
      // invoice (via allocations / deposit applications) so the merged PDF
      // contains the full document trail.
      const invoiceRefs: AttachmentRef[] = attachments.map((a) => ({
        id: a.id,
        fileName: a.fileName,
        mimeType: a.mimeType,
        fetchUrl: `/attachments/file/${a.id}`,
      }));
      const paymentRefs: AttachmentRef[] = paymentAttachments.map((a) => ({
        id: a.id,
        fileName: a.payment?.paymentNumber
          ? `[${a.payment.paymentNumber}] ${a.fileName}`
          : a.fileName,
        mimeType: a.mimeType,
        fetchUrl: `/attachments/file/${a.id}`,
      }));
      const refs: AttachmentRef[] = [...invoiceRefs, ...paymentRefs];
      const merged = await mergeInvoicePdfWithAttachments(invoiceBlob, refs, {
        fetchBinary: async (url) => {
          const res = await api.get(url, { responseType: 'arraybuffer' });
          return res.data as ArrayBuffer;
        },
      });
      const url = URL.createObjectURL(merged);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${invoice.invoiceNumber}_with_lampiran.pdf`;
      link.click();
      URL.revokeObjectURL(url);
      toast.success(t('invoiceDetailDrawer.toast.mergedReady'));
    } catch (err: any) {
      toastDownloadError(err, err?.message || t('invoiceDetailDrawer.toast.mergeFailed'));
    } finally {
      setIsMerging(false);
    }
  };

  const mergedCount = attachments.length + paymentAttachments.length;
  const showMergedPdf = canHaveAttachments && mergedCount > 0;
  const footBtn = 'max-sm:h-11';

  return (
    <>
      <Sheet open guardUnsaved={isEditing} onOpenChange={(open) => !open && onClose()}>
        <SheetContent size="md" className="sm:max-w-2xl">
          <SheetHeader>
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle className="flex items-center gap-2">
                {isSales ? <FileDown className="size-5 text-primary" aria-hidden /> : <Package className="size-5 text-primary" aria-hidden />}
                {isLoading ? t('invoiceDetailDrawer.loading') : invoice?.invoiceNumber ?? (isSales ? t('invoiceDetailDrawer.salesInvoice') : t('invoiceDetailDrawer.purchaseInvoice'))}
              </SheetTitle>
              {pendingRevise && <PendingApprovalBadge />}
            </div>
            <SheetDescription>{isSales ? t('invoiceDetailDrawer.salesInvoice') : t('invoiceDetailDrawer.purchaseInvoice')}</SheetDescription>
          </SheetHeader>

          {pendingRevise && (
            <div className="px-4 pt-3 sm:px-6">
              <PendingApprovalNotice what={t('invoiceDetailDrawer.pendingRevise')} />
            </div>
          )}

          <SheetBody className="px-0 py-0">
            {isLoading || !invoiceId ? (
              <LoadingState label={t('invoiceDetailDrawer.loadingInvoice')} />
            ) : !invoice ? (
              <LoadError error={error} onRetry={() => void refetch()} notFound={{ title: t('invoiceDetailDrawer.notFound') }} />
            ) : (
              <>
                <InvoiceStatusProgress
                  isSales={isSales}
                  status={invoice.status}
                  isOverdue={!!isOverdue}
                  paidAmount={paidAmount}
                  grandTotal={grandTotal}
                  paidPct={paidPct}
                  outstanding={outstanding}
                  paidFromCash={paidFromCash}
                  paidFromDeposit={paidFromDeposit}
                  paidFromReturns={paidFromReturns}
                  paidFromAdjustment={paidFromAdjustment}
                />

                <InvoiceInfoGrid
                  invoice={invoice}
                  party={party}
                  partyLabel={partyLabel}
                  isOverdue={!!isOverdue}
                  isEditing={isEditing}
                  editDueDate={editDueDate}
                  editTerms={editTerms}
                  onEditDueDate={changeDueDate}
                  dueDateError={dueBeforeInvoice ? t('salesInvoiceModal.dueBeforeInvoice') : undefined}
                  onEditTerms={setEditTerms}
                />

                <InvoiceItemsSection
                  invoice={invoice}
                  items={items}
                  isSales={isSales}
                  hasPerItemPph={hasPerItemPph}
                  onCreateDO={can('delivery_order', 'edit') ? () => setCreateDOOpen(true) : undefined}
                />

                {/* Fixed asset lines and their assets (purchase only; `fixedAssets` on GET /:id, E8-R4) */}
                {!isSales && (invoice?.fixedAssets?.accounts.length > 0 || invoice?.fixedAssets?.assets.length > 0) && (
                  <div className="border-b border-border px-6 py-4">
                    <InvoiceFixedAssets invoiceId={invoice.id} invoiceNumber={invoice.invoiceNumber} day={businessDay(invoice.date)} data={invoice.fixedAssets} />
                  </div>
                )}

                {/* Three-way match (purchase only; additive `match` on GET /:id) */}
                {!isSales && invoice?.match && (
                  <div className="border-b border-border px-6 py-4">
                    <ThreeWayMatchPanel match={invoice.match} />
                  </div>
                )}

                {/* Price revision history (purchase only; `revisions` on GET /:id) */}
                {!isSales && invoice?.revisions?.length > 0 && (
                  <div className="border-b border-border px-6 py-4">
                    <InvoiceRevisionHistory revisions={invoice.revisions} />
                  </div>
                )}

                {/* Landed-cost allocations (purchase only; `landedAllocations` on GET /:id, E5-R14) */}
                {!isSales && invoice?.landedAllocations?.length > 0 && (
                  <div className="border-b border-border px-6 py-4">
                    <InvoiceLandedAllocations allocations={invoice.landedAllocations} items={items} partyId={invoice.partyId} />
                  </div>
                )}

                {canHaveAttachments && (
                  <InvoiceAttachmentsSection
                    attachments={attachments}
                    paymentAttachments={paymentAttachments}
                    readOnly={invoice.status === 'Cancelled' || !canEditModule}
                    onUpload={(files) => uploadAttachmentMutation.mutate(files)}
                    onDelete={(id) => deleteAttachmentMutation.mutate(id)}
                  />
                )}

                <InvoiceSummary
                  invoice={invoice}
                  totalQtyLabel={totalQtyLabel}
                  subtotal={taxSummary.subtotal}
                  taxAmount={taxSummary.ppn}
                  hasPerItemTax={taxSummary.perLine}
                  taxPct={taxPct}
                  pphAmount={taxSummary.pph}
                  potongan={potongan}
                  biayaLain={biayaLain}
                  grandTotal={grandTotal}
                  deductions={deductions}
                  netAfterDeductions={netAfterDeductions}
                />

                {isSales && <InvoiceMarginAnalysis items={items} />}

                <InvoicePaymentTimeline
                  entries={paymentTimeline}
                  isSales={isSales}
                  invoiceCancelled={invoice.status === 'Cancelled'}
                  onCancelDepositApp={canCancelDocs && canUseDeposit ? setCancelDepositAppId : undefined}
                />

                {isSales && (
                  <InvoiceArAdjustments
                    adjustments={invoice.arAdjustments ?? []}
                    outstanding={outstanding}
                    limit={Number(invoice.closeRemainderLimit ?? 0)}
                    invoiceCancelled={invoice.status === 'Cancelled'}
                    onClose={can('sales_invoice', 'edit') ? (amount) => arAdjustments.close.mutateAsync(amount) : undefined}
                    onCancel={canCancelDocs && canEditModule ? (id) => arAdjustments.cancel.mutateAsync(id) : undefined}
                    closing={arAdjustments.close.isPending}
                    cancelling={arAdjustments.cancel.isPending}
                    pendingApproval={!!pendingClose}
                  />
                )}

                {/* Apply Deposit Banner (has outstanding) */}
                {outstanding > 0.01 && invoice.status !== 'Cancelled' && (canUseDeposit || partyDepositBalance > 0) && (
                  <div className="space-y-2 border-b border-border px-6 py-3">
                    {partyDepositBalance > 0 && (
                      <div className="flex items-center justify-between rounded-lg border border-warning/30 bg-warning-subtle px-3 py-2 text-xs">
                        <span className="text-warning-text">{isSales ? t('invoiceDetailDrawer.depositBalance.customer') : t('invoiceDetailDrawer.depositBalance.supplier')}</span>
                        <span className="font-semibold tabular-nums text-warning-text">{formatRupiah(partyDepositBalance)}</span>
                      </div>
                    )}
                    {canUseDeposit && (
                      <Button
                        variant="outline"
                        className={cn('w-full', footBtn)}
                        onClick={() => (isSales ? setIsApplyCustomerDepositOpen(true) : setIsApplyDepositOpen(true))}
                        disabled={partyDepositBalance <= 0}
                        title={partyDepositBalance <= 0 ? (isSales ? t('invoiceDetailDrawer.noDepositBalance.customer') : t('invoiceDetailDrawer.noDepositBalance.supplier')) : undefined}
                      >
                        <Wallet aria-hidden /> {t('invoiceDetailDrawer.useDeposit')}
                        {partyDepositBalance <= 0 && <span className="text-xs opacity-70">{t('invoiceDetailDrawer.zeroBalance')}</span>}
                      </Button>
                    )}
                  </div>
                )}

                {/* Notes */}
                <div className="px-6 py-4">
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceDetailDrawer.notes')}</h3>
                  {isEditing ? (
                    <div className="space-y-3">
                      <Textarea
                        aria-label={t('invoiceDetailDrawer.notesAria')}
                        value={editNotes}
                        onChange={(e) => setEditNotes(e.target.value)}
                        rows={3}
                        placeholder={t('invoiceDetailDrawer.notesPlaceholder')}
                        className="resize-none"
                      />
                      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
                        <Button variant="ghost" className={footBtn} onClick={() => discardChangesThen(editChanged, () => setIsEditing(false))} disabled={editMutation.isPending}>
                          {t('invoiceDetailDrawer.cancel')}
                        </Button>
                        <Button className={footBtn} onClick={withValidDates(askAndSaveEdit)} loading={editMutation.isPending} disabled={dueBeforeInvoice}>
                          {!editMutation.isPending && <Save aria-hidden />}
                          {editMutation.isPending ? t('invoiceDetailDrawer.saving') : t('invoiceDetailDrawer.save')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <p className="whitespace-pre-wrap text-sm text-foreground">
                      {invoice.notes || <span className="italic text-muted-foreground">{t('invoiceDetailDrawer.noNotes')}</span>}
                    </p>
                  )}
                </div>
              </>
            )}
          </SheetBody>

          {invoice && (
            <SheetFooter className="flex-wrap sm:justify-between">
              <div className="flex flex-col-reverse gap-2 sm:flex-row">
                {canCancel && (
                  <Button
                    variant="ghost"
                    className={cn('text-danger-text', footBtn)}
                    onClick={() => setConfirmCancel(true)}
                    title={t('invoiceDetailDrawer.cancelInvoiceTitle')}
                  >
                    <Ban aria-hidden /> {t('invoiceDetailDrawer.cancelInvoice')}
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-row sm:flex-wrap [&>*:only-child]:col-span-2">
                {canEdit && !isEditing && (
                  <Button variant="outline" className={footBtn} onClick={startEditing} title={t('invoiceDetailDrawer.editTitle')}>
                    <Pencil aria-hidden /> {t('invoiceDetailDrawer.edit')}
                  </Button>
                )}
                {!isSales && canEdit && onEditFull && Number(invoice?.outstanding ?? 0) === Number(invoice?.grandTotal ?? 0) && (
                  <Button variant="outline" className={footBtn} onClick={() => onEditFull(invoice)} title={t('invoiceDetailDrawer.editFullTitle')}>
                    {t('invoiceDetailDrawer.editFull')}
                  </Button>
                )}
                {!isSales && canEdit && invoice.status !== 'Draft' && (
                  <Button variant="outline" className={footBtn} onClick={revise.openRevise} disabled={!!pendingRevise} title={pendingRevise ? t('invoiceDetailDrawer.awaitingApproval') : t('invoiceDetailDrawer.revisePriceTitle')}>
                    {t('invoiceDetailDrawer.revisePrice')}
                  </Button>
                )}
                {showMergedPdf ? (
                  <Button
                    variant="secondary"
                    className={footBtn}
                    onClick={downloadMergedPdf}
                    loading={isMerging}
                    title={t('invoiceDetailDrawer.mergedPdfTitle', { count: mergedCount, invoiceCount: attachments.length, paymentCount: paymentAttachments.length })}
                  >
                    {!isMerging && <Download aria-hidden />}
                    {t('invoiceDetailDrawer.downloadPdfPlus', { count: mergedCount })}
                  </Button>
                ) : (
                  <PDFDownloadButton
                    build={buildPdf}
                    fileName={`${invoice.invoiceNumber}.pdf`}
                    variant="secondary"
                    className={footBtn}
                    label={t('invoiceDetailDrawer.downloadPdf')}
                  />
                )}
                {canReceive && !isEditing && (
                  <Button className={footBtn} onClick={() => setReceiveOpen(true)}>
                    <Banknote aria-hidden /> {t('invoiceDetailDrawer.receivePayment')}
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
        title={t('invoiceDetailDrawer.confirmCancel.title', { number: invoice?.invoiceNumber ?? '' })}
        description={t('invoiceDetailDrawer.confirmCancel.description', { number: invoice?.invoiceNumber ?? '', amount: formatRupiah(Number(invoice?.grandTotal ?? 0)) })}
        confirmLabel={t('invoiceDetailDrawer.confirmCancel.confirm')}
        loading={cancelMutation.isPending}
        onConfirm={() => cancelMutation.mutateAsync(undefined)}
      />

      <ConfirmDialog
        open={forceCancelMessage !== null}
        onOpenChange={(o) => !o && setForceCancelMessage(null)}
        tone="danger"
        title={t('invoiceDetailDrawer.forceCancel.title')}
        description={t('invoiceDetailDrawer.forceCancel.description', { message: forceCancelMessage ?? '' })}
        confirmLabel={t('invoiceDetailDrawer.forceCancel.confirm')}
        loading={cancelMutation.isPending}
        requireReason={{
          label: t('invoiceDetailDrawer.forceCancel.reasonLabel'),
          minLength: 10,
          placeholder: t('invoiceDetailDrawer.forceCancel.reasonPlaceholder'),
        }}
        onConfirm={(reason) =>
          cancelMutation.mutateAsync({ allowNegativeStock: true, negativeStockReason: (reason ?? '').trim() })
        }
      />

      {/* Revisi Harga (purchase only) */}
      {!isSales && invoice && (
        <InvoiceRevisePriceDialog invoice={invoice} items={items} state={revise} />
      )}

      <ConfirmDialog
        open={cancelDepositAppId !== null}
        onOpenChange={(open) => !open && setCancelDepositAppId(null)}
        tone="danger"
        title={t('invoiceDetailDrawer.confirmCancelDeposit.title')}
        description={t('invoiceDetailDrawer.confirmCancelDeposit.description')}
        confirmLabel={t('invoiceDetailDrawer.confirmCancelDeposit.confirm')}
        loading={cancelDepositAppMutation.isPending}
        onConfirm={() => (cancelDepositAppId ? cancelDepositAppMutation.mutateAsync(cancelDepositAppId) : undefined)}
      />

      {/* Apply Deposit Modal (Purchase). Conditional mount for fresh state. */}
      {!isSales && invoice && isApplyDepositOpen && (
        <ApplyDepositModal
          isOpen={true}
          onClose={() => setIsApplyDepositOpen(false)}
          purchaseInvoiceId={invoiceId!}
          partyId={invoice.partyId ?? invoice.supplier?.id ?? ''}
          invoiceOutstanding={outstanding}
          invoiceDate={invoice.date}
        />
      )}

      {/* Apply Customer Deposit Modal (Sales). Conditional mount so each open
          starts with fresh state — no reset useEffect needed inside the modal. */}
      {isSales && invoice && isApplyCustomerDepositOpen && (
        <ApplyCustomerDepositModal
          isOpen={true}
          onClose={() => setIsApplyCustomerDepositOpen(false)}
          salesInvoiceId={invoiceId!}
          partyId={invoice.partyId ?? invoice.customer?.id ?? ''}
          invoiceOutstanding={outstanding}
          invoiceDate={invoice.date}
        />
      )}

      {receiveOpen && invoice && (
        <PaymentModal
          isOpen
          onClose={() => setReceiveOpen(false)}
          forInvoice={{ id: invoice.id, partyId: invoice.partyId ?? invoice.customer?.id ?? '', outstanding }}
        />
      )}

      {/* Retroactive "Buat Surat Jalan" for sales invoices that don't have a DO yet. */}
      {isSales && invoice && createDOOpen && (
        <DeliveryOrderFromInvoiceModal
          invoiceId={invoiceId!}
          invoiceNumber={invoice.invoiceNumber}
          customerName={party?.name ?? '—'}
          items={items.map((it: any) => ({
            id: it.id,
            itemName: it.itemName,
            quantity: Number(it.quantity),
            unit: it.unit,
            inventoryItemId: it.inventoryItemId ?? null,
          }))}
          onClose={() => setCreateDOOpen(false)}
        />
      )}
      {questions.dialog}
    </>
  );
};

export default InvoiceDetailDrawer;
