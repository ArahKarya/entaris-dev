/** Detail dialog for one approval request: submitted payload, supporting context and decision actions. */
import PurchaseOrderApprovalSummary from '../PurchaseOrderApprovalSummary';
import { PurchaseReturnApprovalSummary } from './PurchaseReturnApprovalSummary';
import { SalesReturnApprovalSummary } from './SalesReturnApprovalSummary';
import { ThreeWayMatchPreview } from '../purchase/ThreeWayMatchPanel';
import { approvalReceiptQtyMismatch, receiptLineRemainder } from '../purchase/receipt-billing';
import AttachmentPreview from '../AttachmentPreview';
import { Check, Pencil, FileText, AlertTriangle, Play } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from 'react-i18next';
import { LOCALE, formatRupiah, formatDate, formatPercentPoints } from '@/lib/format';
import type { correctionLink } from '../../lib/notificationNav';
import { cn } from '../../lib/utils';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { TableScroll } from '@/components/ui/scroll-box';
import { StatusBadge } from '@/components/shared';
import { pinnedDialogClass, PinnedBody, PinnedFooter, PinnedHeader } from '../overlays/dialog-parts';
import type { ApprovalRequest } from '../ApprovalPanel';
import { NoteCostLine } from './NoteCostLine';
import { approvalCostLines, approvalTypeLabel, fmtDate, fmtNum, isAiToolApproval, isEditApprovalType, isForwardedRequest, piLineTotal, prodCostSummary, resolvePiTotals } from './approval-utils';
import { EditComparisonView } from './EditComparisonView';
import { QueuedRevisionPreview } from './QueuedRevisionPreview';
import { AiToolApprovalSummary } from './AiToolApprovalSummary';
import { LoweredHppNotice } from '@/components/production/LoweredHppNotice';
import { OpnameApprovalSummary } from '@/components/stock-opname/OpnameApprovalSummary';
import { OriginWarnings, ViaAira } from './OriginNotice';
import { OwnConfirmNote } from './OwnConfirmNote';
import { mayOnlyReject, SELF_DECISION_REASON_MIN, showsDecisionButtons, type DecisionAccess } from './decision-access';

export interface ApprovalDetailDialogProps {
  request: ApprovalRequest | null;
  onClose: () => void;
  /** What the signed-in user may do with this request (decision-access.ts); `none` unless Pending. */
  decision: DecisionAccess;
  currentUserId: string | null;
  detailCtx: any;
  detailCtxLoading: boolean;
  partyName: (partyId: string | null | undefined) => string;
  warehouseMap: Record<string, string>;
  machineMap: Record<string, string>;
  itemName: (id: string | null | undefined) => string;
  itemUnit: (id: string | null | undefined) => string;
  onResubmit?: (req: ApprovalRequest) => void;
  /** For its requester: where a request that came back is corrected, when it has no form of its own. */
  correction?: ReturnType<typeof correctionLink>;
  onViewDocument?: (req: ApprovalRequest) => void;
  /** The requester runs their own request (`decision.kind` is `run`). */
  onRun: (id: string) => void;
  onReject: (id: string) => void;
  onRevision: (id: string) => void;
  /** `notes` is the approval note; required as the variance reason when the context says so (E5-R11). */
  onApprove: (id: string, notes?: string) => void;
}

export function ApprovalDetailDialog(props: ApprovalDetailDialogProps) {
  const { request, onClose } = props;
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && onClose()}>
      {request && <DetailContent key={request.id} {...props} request={request} />}
    </Dialog>
  );
}

function DetailContent({
  request: detailReq,
  onClose,
  decision,
  currentUserId,
  detailCtx,
  detailCtxLoading,
  partyName,
  warehouseMap,
  machineMap,
  itemName,
  itemUnit,
  onResubmit,
  correction,
  onViewDocument,
  onRun,
  onReject,
  onRevision,
  onApprove,
}: ApprovalDetailDialogProps & { request: ApprovalRequest }) {
  const { t } = useTranslation('approvals');
  const p = detailReq.payload ?? {};
  const isProd = detailReq.documentType === 'ProductionRun';
  const isDO = detailReq.documentType === 'DeliveryOrder';
  const isPO = detailReq.documentType === 'PurchaseOrder';
  const isPurchaseReturn = detailReq.documentType === 'PurchaseReturn';
  const isSalesReturn = detailReq.documentType === 'SalesReturn';
  const isEdit = isEditApprovalType(detailReq.documentType);
  const piItems: any[] = p.items ?? [];
  // Account of a purchase invoice line without item, or of biayaLain (E5-R10), from the context lookups.
  const accountLabel = (id: unknown): string | null => {
    if (typeof id !== 'string' || !id) return null;
    const acc = detailCtx?.accounts?.[id];
    return acc ? `${acc.accountNumber} · ${acc.name}` : id;
  };
  const inputs: any[] = p.inputs ?? [];
  const outputs: any[] = p.outputs ?? [];
  // As approving costs them: a line citing a standard at the standard's current numbers (E6-R6).
  const costs = approvalCostLines(p.costs, isProd ? detailCtx?.costStandards : null);
  const runMachines: any[] = p.runMachines ?? [];
  const downtimes: any[] = p.downtimes ?? [];
  const processIds: string[] = p.processIds ?? [];
  const basisLabel = (basis: unknown): string =>
    basis === 'InputQty' || basis === 'OutputQty' || basis === 'Fixed' ? t(`detail.basis.${basis}`) : String(basis ?? '');
  const fmtT = (v: any) => (v ? new Date(v).toLocaleString(LOCALE, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
  const pi = isProd || isDO || isEdit || isPurchaseReturn || isSalesReturn || isAiToolApproval(detailReq.documentType) ? null : resolvePiTotals(detailCtx, p);
  // Phones: the amount being decided stands above the lines, not only below them.
  const phoneTotal = detailReq.documentType === 'PurchaseInvoice' ? pi?.grandTotal : isPO && detailReq.amount != null ? Number(detailReq.amount) : undefined;
  // A weighing column that is empty on every line (a service invoice) only pushes the amounts out of view.
  const shown = {
    receipt: piItems.some((it) => it.goodsReceiptItemId && detailCtx?.sttLines?.[it.goodsReceiptItemId]?.sttNumber),
    vehicle: piItems.some((it) => it.nomorMobil),
    moisture: piItems.some((it) => it.kualitas != null && it.kualitas !== ''),
    truck: piItems.some((it) => Number(it.timbanganTruk ?? 0) > 0),
    refaksi: piItems.some((it) => Number(it.refaksi ?? 0) > 0),
  };
  const piFromServer = !!detailCtx?.piTotals;
  const costSummary = isProd ? prodCostSummary(p, itemUnit, detailCtx?.costStandards) : null;
  const docLabel = approvalTypeLabel(detailReq.documentType);
  const isAi = isAiToolApproval(detailReq.documentType);
  // Soft match rules (owner decision #7): with a price above the PO or over-billing, the approval
  // note is required and becomes the invoice's reason.
  const [approveNote, setApproveNote] = useState('');
  const noteRequired = !!detailCtx?.piMatch?.noteRequired;
  const minNote: number = detailCtx?.piMatch?.minNoteLength ?? 10;
  // A super-admin deciding their own request gives a reason (owner decision #24); the approval note
  // carries it, so a PI variance note and the reason are one text.
  const selfDecision = decision.kind === 'selfWithReason';
  const canDecide = showsDecisionButtons(decision);
  const minApproveNote = Math.max(noteRequired ? minNote : 0, selfDecision ? SELF_DECISION_REASON_MIN : 0);
  const noteMissing = approveNote.trim().length < minApproveNote;

  return (
    <DialogContent size={isProd || isDO ? 'lg' : 'doc'} className={pinnedDialogClass}>
      <PinnedHeader>
        <DialogTitle>{t('detail.title', { type: docLabel })}</DialogTitle>
        <DialogDescription>
          <StatusBadge
            status={detailReq.status}
            docType="approval"
            className="align-middle"
            {...(isForwardedRequest(detailReq) ? { label: t('aiTool.forwardedStatus'), tone: 'warning' as const } : {})}
          />{' '}
          {t('detail.requestedBy', { name: detailReq.requester.fullName, role: detailReq.requester.role })} •{' '}
          {fmtDate(detailReq.createdAt)} <ViaAira request={detailReq} />
          {detailReq.documentNumber && detailReq.status === 'Approved' && <span className="ml-2 font-mono">{detailReq.documentNumber}</span>}
        </DialogDescription>
      </PinnedHeader>
      <PinnedBody className="space-y-4 text-sm">
        <OriginWarnings request={detailReq} />
        {detailReq.noteCost && <NoteCostLine noteCost={detailReq.noteCost} className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-foreground" />}
        {detailReq.notes && (detailReq.status === 'Rejected' || detailReq.status === 'NeedsRevision') && (
          <div className="text-xs bg-warning-subtle border border-warning/30 rounded px-3 py-2 text-warning-text">
            <span className="font-medium">{detailReq.status === 'Rejected' ? t('reason.rejected') : t('reason.revision')}</span> {detailReq.notes}
          </div>
        )}
        {phoneTotal !== undefined && (
          <p className="flex items-baseline justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2 sm:hidden" data-testid="phone-total">
            <span className="text-xs text-muted-foreground">{t('detail.invoice.grandTotal')}{!isPO && !piFromServer && <> {t('detail.invoice.estimate')}</>}</span>
            <span className="num font-semibold text-foreground">{formatRupiah(phoneTotal)}</span>
          </p>
        )}
        {/* Info umum */}
        {!isEdit && !isAi && <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
          {p.date && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.date')}</span> <span className="text-foreground">{formatDate(p.date)}</span>
            </div>
          )}
          {!isProd && p.partyId && (
            <div>
              <span className="text-muted-foreground">{isDO ? t('detail.fields.customer') : t('detail.fields.supplier')}</span> <span className="text-foreground">{partyName(p.partyId)}</span>
            </div>
          )}
          {!isProd && p.dueDate && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.dueDate')}</span> <span className="text-foreground">{formatDate(p.dueDate)}</span>
            </div>
          )}
          {!isProd && p.terms && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.terms')}</span> <span className="text-foreground">{p.terms}</span>
            </div>
          )}
          {!isProd && p.customerRefNo && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.refNo')}</span> <span className="text-foreground">{p.customerRefNo}</span>
            </div>
          )}
          {isProd && p.consignmentOwnerId && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.consignmentOwner')}</span> <span className="text-foreground">{partyName(p.consignmentOwnerId)}</span>
            </div>
          )}
          {isProd && p.warehouseId && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.warehouse')}</span> <span className="text-foreground">{warehouseMap[p.warehouseId] ?? '—'}</span>
            </div>
          )}
          {isProd && p.shift && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.shift')}</span> <span className="text-foreground">{p.shift}</span>
            </div>
          )}
          {isProd && p.shiftLead && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.shiftLead')}</span> <span className="text-foreground">{p.shiftLead}</span>
            </div>
          )}
          {isProd && p.manpowerCount != null && (
            <div>
              <span className="text-muted-foreground">{t('detail.fields.manpower')}</span> <span className="text-foreground">{p.manpowerCount}</span>
            </div>
          )}
          {isProd && (p.plannedStart || p.plannedEnd) && (
            <div className="col-span-2">
              <span className="text-muted-foreground">{t('detail.fields.shiftWindow')}</span>{' '}
              <span className="text-foreground">
                {fmtT(p.plannedStart)} – {fmtT(p.plannedEnd)}
              </span>
            </div>
          )}
          {isProd && (p.breakStart || p.breakEnd) && (
            <div className="col-span-2">
              <span className="text-muted-foreground">{t('detail.fields.break')}</span>{' '}
              <span className="text-foreground">
                {fmtT(p.breakStart)} – {fmtT(p.breakEnd)}
              </span>
            </div>
          )}
          {p.notes && (
            <div className="col-span-2">
              <span className="text-muted-foreground">{t('detail.fields.notes')}</span> <span className="text-foreground">{p.notes}</span>
            </div>
          )}
        </div>}

        {!isAi && Number(p._hpp?.variance) > 0 && <LoweredHppNotice variance={p._hpp.variance} reason={p.hppOverrideReason} />}
        {isAi ? (
          <AiToolApprovalSummary
            payload={detailReq.payload}
            status={detailReq.status}
            amountState={detailReq.amountState}
            attachmentsOf={detailCtx?.requestAttachments?.length > 0 ? detailReq.id : undefined}
            ownRun={detailReq.confirmMode === 'self'}
            present={detailCtx?.present}
            lineComparison={detailCtx?.lineComparison}
          />
        ) : isEdit ? (
          <>
            <EditComparisonView
              comparison={detailCtx?.comparison}
              loading={detailCtxLoading}
              ownRequest={detailReq.requestedBy === currentUserId}
              amountText={detailReq.documentType === 'ProductionRunEdit' ? `${fmtNum(Number(detailReq.amount ?? 0))} kg` : formatRupiah(Number(detailReq.amount ?? 0))}
              onViewTarget={onViewDocument ? () => onViewDocument(detailReq) : undefined}
            />
            {detailReq.documentType === 'PurchaseInvoiceRevisePrice' && detailReq.status === 'Pending' && (
              <QueuedRevisionPreview invoiceId={detailReq.documentId ?? null} payload={p} />
            )}
          </>
        ) : isPO ? (
          detailReq.documentId ? (
            <PurchaseOrderApprovalSummary poId={detailReq.documentId} />
          ) : null
        ) : detailReq.documentType === 'StockOpname' ? (
          <OpnameApprovalSummary payload={p} />
        ) : isPurchaseReturn ? (
          <PurchaseReturnApprovalSummary payload={p} />
        ) : isSalesReturn ? (
          <SalesReturnApprovalSummary view={detailCtx?.salesReturn} loading={detailCtxLoading} amount={detailReq.amount == null ? null : Number(detailReq.amount)} />
        ) : isDO ? (
          <>
            {p.negativeStockReason && (
              <div className="rounded-lg border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-text">
                <span className="font-semibold">{t('detail.deliveryOrder.negativeStockReason')}</span> {p.negativeStockReason}
              </div>
            )}
            <div>
              <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.deliveryOrder.itemsShipped')}</p>
              <div className="border border-border rounded-lg divide-y divide-border">
                {piItems.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">—</p>
                ) : (
                  piItems.map((it, i) => (
                    <div key={i} className="px-3 py-2 flex items-center justify-between text-xs">
                      <div className="text-foreground">
                        <span className="font-medium">{it.itemName ?? '—'}</span>
                        {it.warehouseId && <span className="text-muted-foreground"> · {warehouseMap[it.warehouseId] ?? t('detail.deliveryOrder.warehouseFallback')}</span>}
                      </div>
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {fmtNum(Number(it.quantity ?? 0))} {it.unit ?? ''}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        ) : isProd ? (
          <>
            {p.allowNegativeStock === true && (
              <div className="rounded-lg border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-text">
                <p className="font-semibold">{t('detail.production.negativeStockBypass')}</p>
                {p.negativeStockReason && (
                  <p className="mt-0.5">
                    <span className="font-semibold">{t('detail.production.negativeStockReason')}</span> {p.negativeStockReason}
                  </p>
                )}
              </div>
            )}
            <div>
              <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.production.inputs')}</p>
              <div className="border border-border rounded-lg divide-y divide-border">
                {inputs.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">—</p>
                ) : (
                  inputs.map((it, i) => (
                    <div key={i} className="px-3 py-2 flex items-center justify-between text-xs">
                      <span className="text-foreground">
                        {itemName(it.itemId)}
                      </span>
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {fmtNum(Number(it.quantity ?? 0))} {itemUnit(it.itemId)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
            <div>
              <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.production.outputs')}</p>
              <div className="border border-border rounded-lg divide-y divide-border">
                {outputs.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">—</p>
                ) : (
                  outputs.map((it, i) => (
                    <div key={i} className="px-3 py-2 flex items-center justify-between text-xs">
                      <span className="text-foreground">
                        {itemName(it.itemId)}
                        {it.isByProduct && <span className="ml-1.5 text-xs px-1 py-0.5 bg-warning-subtle text-warning-text rounded font-medium">{t('detail.production.byProduct')}</span>}
                      </span>
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {fmtNum(Number(it.quantity ?? 0))} {itemUnit(it.itemId)}
                        {it.unitPrice != null && Number(it.unitPrice) > 0 && <span className="text-info-text ml-1">@{formatRupiah(Number(it.unitPrice))}</span>}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
            {costs.length > 0 && (
              <div>
                <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.production.costs')}</p>
                <div className="border border-border rounded-lg divide-y divide-border">
                  {costs.map((c, i) => (
                    <div key={i} className="px-3 py-2 flex items-center justify-between text-xs">
                      <span className="text-foreground">
                        {c.description || '—'} <span className="text-muted-foreground">({c.costSide === 'OutputSide' ? t('detail.production.costSideOutput') : t('detail.production.costSideInput')})</span>
                        {c.fromStandard && <span className="ml-1.5 text-xs px-1 py-0.5 bg-info-subtle text-info-text rounded font-medium">{t('detail.production.rateFromStandard')}</span>}
                      </span>
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {formatRupiah(c.rate)} <span className="text-muted-foreground">{basisLabel(c.basis)}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {runMachines.length > 0 && (
              <div>
                <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.production.machines')}</p>
                <div className="border border-border rounded-lg divide-y divide-border">
                  {runMachines.map((m, i) => (
                    <div key={i} className="px-3 py-2 flex items-center justify-between text-xs">
                      <span className="text-foreground">{machineMap[m.machineId] ?? t('detail.production.machineFallback')}</span>
                      <span className="font-mono text-muted-foreground">
                        {fmtT(m.startAt)} – {fmtT(m.endAt)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {downtimes.length > 0 && (
              <div>
                <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.production.downtime')}</p>
                <div className="border border-border rounded-lg divide-y divide-border">
                  {downtimes.map((d, i) => (
                    <div key={i} className="px-3 py-2 flex items-center justify-between text-xs">
                      <span className="text-foreground">
                        {d.category}
                        {d.machineId ? ` • ${machineMap[d.machineId] ?? t('detail.production.machineShortFallback')}` : ''}
                        {d.reason ? `: ${d.reason}` : ''}
                      </span>
                      <span className="font-mono tabular-nums text-muted-foreground">{t('detail.minutes', { value: fmtNum(Number(d.durationMin ?? 0)) })}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {processIds.length > 0 && (
              <div>
                <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.production.processes')}</p>
                <p className="text-xs text-muted-foreground">{t('detail.production.processCount', { count: processIds.length })}</p>
              </div>
            )}
            {/* Estimasi HPP */}
            <div className="bg-muted/50 border border-border rounded-lg p-3">
              <p className="text-xs font-semibold text-foreground mb-1">{t('detail.production.hppEstimate')}</p>
              <p className="text-xs text-muted-foreground">
                {t('detail.production.costSummary', { cost: formatRupiah(costSummary?.costTotal ?? 0), byproduct: formatRupiah(costSummary?.byproductValue ?? 0) })}
                <br />
                <span className="text-warning-text">{t('detail.production.hppFinalNote')}</span>
              </p>
            </div>
          </>
        ) : (
          <>
            {/* Ringkasan supplier & kontrol */}
            {(() => {
              const totalKg = piItems
                .filter((it) => String(it.unit ?? '').toLowerCase() === 'kg')
                .reduce((a, it) => a + Number(it.timbanganDiterima ?? it.quantity ?? 0), 0);
              const totalTruk = piItems.reduce((a, it) => a + Number(it.timbanganTruk ?? 0), 0);
              const totalRef = piItems.reduce((a, it) => a + Number(it.refaksi ?? 0), 0);
              const sup = detailCtx?.supplier;
              const warn: string[] = [];
              for (const it of piItems) {
                const sl = it.goodsReceiptItemId ? detailCtx?.sttLines?.[it.goodsReceiptItemId] : null;
                if (sl?.alreadyInvoiced) warn.push(t('detail.invoice.warnAlreadyInvoiced', { stt: sl.sttNumber, invoice: sl.alreadyInvoiced }));
                if (sl?.sttStatus === 'Cancelled') warn.push(t('detail.invoice.warnCancelled', { stt: sl.sttNumber }));
                const q = Number(it.timbanganDiterima ?? it.quantity ?? 0);
                const refaksi = Number(it.refaksi ?? 0);
                // Measured against what is left to bill on the STT line (E5-R12), per billing mode.
                if (sl && approvalReceiptQtyMismatch({ qty: q, refaksi, billingMode: it.billingMode }, sl))
                  warn.push(
                    it.billingMode === 'partial'
                      ? t('detail.invoice.warnOverRemainder', { stt: sl.sttNumber, received: fmtNum(q), remainder: fmtNum(receiptLineRemainder(sl)) })
                      : t('detail.invoice.warnQtyMismatch', {
                          stt: sl.sttNumber,
                          received: fmtNum(q),
                          refaksi: fmtNum(refaksi),
                          sttQty: fmtNum(receiptLineRemainder(sl)),
                        }),
                  );
                if (!it.goodsReceiptItemId && it.inventoryItemId) warn.push(t('detail.invoice.warnNoStt', { item: it.itemName }));
                if (!it.goodsReceiptItemId && !it.inventoryItemId && !it.isLandedCost && !it.accountId)
                  warn.push(t('detail.invoice.warnNoAccount', { item: it.itemName }));
              }
              return (
                <>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                    <div className="rounded-lg border border-border bg-muted/50 px-3 py-2">
                      <p className="text-xs uppercase tracking-wide text-muted-foreground">{t('detail.invoice.totalReceived')}</p>
                      <p className="text-sm font-semibold text-foreground tabular-nums">{fmtNum(totalKg)} kg</p>
                      {totalTruk > 0 && (
                        <p className="text-xs text-muted-foreground">
                          {t('detail.invoice.truckRefaksi', { truck: fmtNum(totalTruk), refaksi: fmtNum(totalRef) })}
                          {totalTruk > 0 ? ` (${formatPercentPoints((totalRef / totalTruk) * 100, 2)})` : ''}
                        </p>
                      )}
                    </div>
                    <div className="rounded-lg border border-border bg-muted/50 px-3 py-2">
                      <p className="text-xs uppercase tracking-wide text-muted-foreground">{t('detail.invoice.avgPrice')}</p>
                      <p className="text-sm font-semibold text-foreground tabular-nums">
                        {totalKg > 0 ? formatRupiah(Math.round((pi?.grandTotal ?? 0) / totalKg)) : '—'}
                      </p>
                      <p className="text-xs text-muted-foreground">{t('detail.invoice.avgPriceHint')}</p>
                    </div>
                    <div className="rounded-lg border border-border bg-muted/50 px-3 py-2">
                      <p className="text-xs uppercase tracking-wide text-muted-foreground">{t('detail.invoice.supplierPayables')}</p>
                      <p className="text-sm font-semibold text-foreground tabular-nums">{sup ? formatRupiah(sup.openOutstanding) : '—'}</p>
                      <p className="text-xs text-muted-foreground">{sup ? t('detail.invoice.unpaidInvoices', { count: Number(sup.openInvoiceCount ?? 0) }) : ''}</p>
                    </div>
                    <div className="rounded-lg border border-border bg-muted/50 px-3 py-2">
                      <p className="text-xs uppercase tracking-wide text-muted-foreground">{t('detail.invoice.deposit')}</p>
                      <p className={cn('text-sm font-semibold tabular-nums', (sup?.depositBalance ?? 0) > 0 ? 'text-success-text' : 'text-foreground')}>
                        {sup ? formatRupiah(sup.depositBalance) : '—'}
                      </p>
                      <p className="text-xs text-muted-foreground">{(sup?.depositBalance ?? 0) > 0 ? t('detail.invoice.depositHint') : ''}</p>
                    </div>
                  </div>
                  {warn.length > 0 && (
                    <div className="rounded-lg border border-danger/30 bg-danger-subtle px-3 py-2 text-xs text-danger-text space-y-0.5">
                      <p className="flex items-center gap-1 font-semibold"><AlertTriangle className="size-3.5" aria-hidden />{t('detail.invoice.needsCheck')}</p>
                      {warn.map((w, k) => (
                        <p key={k}>• {w}</p>
                      ))}
                    </div>
                  )}
                </>
              );
            })()}

            <div>
              <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.invoice.itemsTitle', { count: piItems.length })}</p>
              {piItems.length === 0 ? (
                <p className="text-xs text-muted-foreground">—</p>
              ) : (
                <TableScroll label={t('detail.invoice.itemsRegion')} frameClassName="rounded-lg border border-border">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/50 text-muted-foreground text-xs uppercase tracking-wide">
                      <tr>
                        <th className="px-2 py-2 text-left">#</th>
                        {shown.receipt && <th className="px-2 py-2 text-left max-sm:hidden">{t('detail.invoice.columns.stt')}</th>}
                        <th className="px-2 py-2 text-left">{t('detail.invoice.columns.itemWarehouse')}</th>
                        {shown.vehicle && <th className="px-2 py-2 text-left">{t('detail.invoice.columns.vehicle')}</th>}
                        {shown.moisture && <th className="px-2 py-2 text-right">{t('detail.invoice.columns.moisture')}</th>}
                        {shown.truck && <th className="px-2 py-2 text-right">{t('detail.invoice.columns.truckWeight')}</th>}
                        {shown.refaksi && <th className="px-2 py-2 text-right">{t('detail.invoice.columns.refaksi')}</th>}
                        <th className="px-2 py-2 text-right">{t('detail.invoice.columns.received')}</th>
                        <th className="px-2 py-2 text-right">{t('detail.invoice.columns.price')}</th>
                        <th className="px-2 py-2 text-right">{t('detail.invoice.columns.lastPrice')}</th>
                        <th className="px-2 py-2 text-right">{t('detail.invoice.columns.taxDeduction')}</th>
                        <th className="px-2 py-2 text-right">{t('detail.invoice.columns.subtotal')}</th>
                        <th className="px-2 py-2 text-left">{t('detail.invoice.columns.description')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {piItems.map((it, i) => {
                        const qty = Number(it.timbanganDiterima ?? it.quantity ?? 0);
                        const sl = it.goodsReceiptItemId ? detailCtx?.sttLines?.[it.goodsReceiptItemId] : null;
                        const hist: any[] = it.inventoryItemId ? (detailCtx?.priceHistory?.[it.inventoryItemId] ?? []) : [];
                        const lastSame = hist.find((h) => h.sameSupplier);
                        const last = lastSame ?? hist[0];
                        const rate = Number(it.rate ?? 0);
                        const diff = last ? rate - last.rate : 0;
                        const qtyMismatch = sl && approvalReceiptQtyMismatch({ qty, refaksi: Number(it.refaksi ?? 0), billingMode: it.billingMode }, sl);
                        const remainder = sl ? receiptLineRemainder(sl) : null;
                        const tax: string[] = [];
                        if (Number(it.discount ?? 0) > 0) tax.push(t('detail.invoice.taxDiscount', { value: it.discount }));
                        if (Number(it.taxPct ?? 0) > 0) tax.push(t('detail.invoice.taxPpn', { value: it.taxPct }));
                        if (Number(it.pphPct ?? 0) > 0) tax.push(t('detail.invoice.taxPph', { value: it.pphPct }));
                        if (Number(it.potonganItem ?? 0) > 0) tax.push(`−${formatRupiah(Number(it.potonganItem))}`);
                        const ket = it.description || sl?.description;
                        const ref = Number(it.refaksi ?? 0);
                        const truk = Number(it.timbanganTruk ?? 0);
                        return (
                          <tr key={i} className={cn('align-top', (sl?.alreadyInvoiced || sl?.sttStatus === 'Cancelled') && 'bg-danger-subtle')}>
                            <td className="px-2 py-2 text-muted-foreground">{i + 1}</td>
                            {shown.receipt && <td className="px-2 py-2 font-mono text-foreground whitespace-nowrap max-sm:hidden">
                              {sl?.sttNumber ?? <span className="text-muted-foreground">—</span>}
                              {sl?.sttDate && (
                                <div className="text-xs text-muted-foreground font-sans">
                                  {new Date(sl.sttDate).toLocaleDateString(LOCALE, { day: '2-digit', month: 'short' })}
                                </div>
                              )}
                            </td>}
                            <td className="px-2 py-2">
                              <div className="font-medium text-foreground">{it.itemName ?? '—'}</div>
                              {/* Phones: quantity, price and subtotal stacked here, the columns are reached by sliding. */}
                              <div className="num text-xs text-foreground sm:hidden" data-testid={`phone-line-${i}`}>
                                <div>{fmtNum(qty)} {it.unit ?? ''} × {formatRupiah(rate)}</div>
                                <div className="font-semibold">{formatRupiah(Math.round(piLineTotal(it)))}</div>
                                {sl?.sttNumber && <div className="font-mono text-muted-foreground">{sl.sttNumber}</div>}
                              </div>
                              {it.warehouseId && <div className="text-xs text-muted-foreground">{warehouseMap[it.warehouseId] ?? t('detail.deliveryOrder.warehouseFallback')}</div>}
                              {!it.goodsReceiptItemId && !it.inventoryItemId && (it.isLandedCost ? (
                                <div className="text-xs text-info-text">{t('detail.invoice.lineLanded')}</div>
                              ) : accountLabel(it.accountId) && (
                                <div className="text-xs text-muted-foreground">{t('detail.invoice.lineAccount', { account: accountLabel(it.accountId) })}</div>
                              ))}
                            </td>
                            {shown.vehicle && <td className="px-2 py-2 whitespace-nowrap text-muted-foreground">{it.nomorMobil ?? '—'}</td>}
                            {shown.moisture && <td className="px-2 py-2 text-right tabular-nums">{it.kualitas ?? '—'}</td>}
                            {shown.truck && <td className="px-2 py-2 text-right tabular-nums">{truk > 0 ? fmtNum(truk) : '—'}</td>}
                            {shown.refaksi && <td className="px-2 py-2 text-right tabular-nums">
                              {ref > 0 ? fmtNum(ref) : '—'}
                              {ref > 0 && truk > 0 && <div className="text-xs text-muted-foreground">{formatPercentPoints((ref / truk) * 100, 2)}</div>}
                            </td>}
                            <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">
                              <span className="font-medium">{fmtNum(qty)}</span> <span className="text-muted-foreground">{it.unit ?? ''}</span>
                              {sl && (
                                <div className={cn('text-xs', qtyMismatch ? 'text-danger-text font-semibold' : 'text-muted-foreground')}>
                                  {t('detail.invoice.sttQty', { qty: fmtNum(Number(sl.quantity)) })}
                                  {remainder !== null && remainder !== Number(sl.quantity) && (
                                    <> · {t('detail.invoice.sttRemainder', { qty: fmtNum(remainder) })}</>
                                  )}
                                </div>
                              )}
                              {it.goodsReceiptItemId && (
                                <div className="text-xs text-muted-foreground">
                                  {t(it.billingMode === 'partial' ? 'detail.invoice.billingPartial' : 'detail.invoice.billingFinal')}
                                </div>
                              )}
                            </td>
                            <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">{formatRupiah(rate)}</td>
                            <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">
                              {last ? (
                                <div
                                  title={hist
                                    .map((h) => `${h.invoiceNumber} · ${new Date(h.date).toLocaleDateString(LOCALE)} · ${h.supplier} · ${formatRupiah(h.rate)}`)
                                    .join('\n')}
                                >
                                  <span className="text-muted-foreground">{formatRupiah(last.rate)}</span>
                                  {diff !== 0 && (
                                    <span className={cn('ml-1 text-xs font-semibold', diff > 0 ? 'text-danger-text' : 'text-success-text')}>
                                      {diff > 0 ? '▲' : '▼'}
                                      {formatRupiah(Math.abs(diff))}
                                    </span>
                                  )}
                                  <div className="text-xs text-muted-foreground">
                                    {lastSame ? t('detail.invoice.thisSupplier') : (last.supplier ?? t('detail.invoice.otherSupplier'))} ·{' '}
                                    {new Date(last.date).toLocaleDateString(LOCALE, { day: '2-digit', month: 'short' })}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </td>
                            <td className="px-2 py-2 text-right text-xs text-muted-foreground">{tax.length ? tax.join(' · ') : '—'}</td>
                            <td className="px-2 py-2 text-right tabular-nums font-medium whitespace-nowrap">{formatRupiah(Math.round(piLineTotal(it)))}</td>
                            <td className="px-2 py-2 text-muted-foreground">
                              {ket ?? <span className="text-muted-foreground">—</span>}
                              {sl?.alreadyInvoiced && <div className="text-xs text-danger-text font-semibold">{t('detail.invoice.alreadyIn', { invoice: sl.alreadyInvoiced })}</div>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </TableScroll>
              )}
              <p className="text-xs text-muted-foreground mt-1">
                {t('detail.invoice.lastPriceNote')}
              </p>
            </div>
            <ThreeWayMatchPreview items={piItems} />
            {noteRequired && canDecide && (
              <div role="alert" className="space-y-2 rounded-lg border border-warning/30 bg-warning-subtle p-3 text-xs text-warning-text">
                <p className="font-medium">{t('detail.invoice.matchNote.title', { count: detailCtx.piMatch.variances?.length ?? 0 })}</p>
                <Textarea
                  aria-label={t('detail.invoice.matchNote.label')}
                  value={approveNote}
                  onChange={(e) => setApproveNote(e.target.value)}
                  placeholder={t('detail.invoice.matchNote.placeholder', { min: minApproveNote })}
                  className="text-xs"
                  rows={2}
                />
              </div>
            )}
            {/* Lampiran: pengajuan + STT sumber */}
            <div>
              <p className="text-xs font-semibold text-foreground mb-1.5">{t('detail.invoice.attachments')}</p>
              {detailCtxLoading ? (
                <p className="text-xs text-muted-foreground">{t('detail.invoice.loadingAttachments')}</p>
              ) : (
                <div className="space-y-3">
                  {(detailCtx?.requestAttachments?.length ?? 0) > 0 && (
                    <div>
                      <p className="text-[11px] text-muted-foreground mb-1">{t('detail.invoice.fromRequest', { n: detailCtx.requestAttachments.length })}</p>
                      <AttachmentPreview referenceType="approval_request" referenceId={detailReq.id} canDelete={false} />
                    </div>
                  )}
                  {(detailCtx?.stts ?? []).map((s: any) => (
                    <div key={s.id}>
                      <p className="text-[11px] text-muted-foreground mb-1">
                        <span className="font-mono text-foreground">{s.sttNumber}</span>
                        {s.date && <> · {new Date(s.date).toLocaleDateString(LOCALE, { day: '2-digit', month: 'short', year: 'numeric' })}</>}
                        {s.nomorMobil && <> · {s.nomorMobil}</>}
                        {s.driverName && <> · {t('detail.invoice.driver', { name: s.driverName })}</>}
                        {s.status === 'Cancelled' && <span className="ml-1 text-danger-text font-medium">{t('detail.invoice.sttCancelled')}</span>}
                      </p>
                      {s.attachments?.length > 0 ? (
                        <AttachmentPreview referenceType="goods_receipt" referenceId={s.id} canDelete={false} />
                      ) : (
                        <p className="text-xs text-warning-text">{t('detail.invoice.noSttAttachments')}</p>
                      )}
                    </div>
                  ))}
                  {(detailCtx?.requestAttachments?.length ?? 0) === 0 && (detailCtx?.stts?.length ?? 0) === 0 && (
                    <p className="text-xs text-warning-text">{t('detail.invoice.noAttachments')}</p>
                  )}
                </div>
              )}
            </div>
            {/* Totals: server figures (posting formula), local estimate while the context loads */}
            <div className="bg-muted/50 border border-border rounded-lg p-3 space-y-1 text-xs">
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t('detail.invoice.subtotal')}</span>
                <span className="font-mono tabular-nums">{formatRupiah(pi?.subtotal ?? 0)}</span>
              </div>
              {(pi?.potonganItem ?? 0) > 0 && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">{t('detail.invoice.lineDiscountIncluded')}</span>
                  <span className="font-mono tabular-nums text-muted-foreground">{formatRupiah(pi?.potonganItem ?? 0)}</span>
                </div>
              )}
              {(pi?.biayaLain ?? 0) !== 0 && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">
                    {t('detail.invoice.otherCosts')}
                    <span className="block text-xs">
                      {accountLabel(p.biayaLainAccountId)
                        ? t('detail.invoice.lineAccount', { account: accountLabel(p.biayaLainAccountId) })
                        : piItems.some((it) => it.goodsReceiptItemId) && t('detail.invoice.otherCostsLanded')}
                    </span>
                  </span>
                  <span className="font-mono tabular-nums">{formatRupiah(pi?.biayaLain ?? 0)}</span>
                </div>
              )}
              <div className="flex justify-between pt-1 border-t border-border font-semibold text-foreground">
                <span>
                  {t('detail.invoice.grandTotal')}
                  {!piFromServer && <> <span className="text-xs font-normal text-muted-foreground">{t('detail.invoice.estimate')}</span></>}
                </span>
                <span className="font-mono tabular-nums">{formatRupiah(pi?.grandTotal ?? 0)}</span>
              </div>
              {pi?.headerPotonganMismatch && (
                <p className="pt-1 text-warning-text">{t('detail.invoice.headerDiscountMismatch')}</p>
              )}
            </div>
          </>
        )}
        {/* An AIRA request and a purchase invoice list theirs above. */}
        {!isAi && detailReq.documentType !== 'PurchaseInvoice' && detailCtx?.requestAttachments?.length > 0 && (
          <div>
            <p className="mb-1.5 text-xs font-semibold text-foreground">{t('aiTool.attachments')}</p>
            <AttachmentPreview referenceType="approval_request" referenceId={detailReq.id} canDelete={false} />
          </div>
        )}
        {selfDecision && !noteRequired && (
          <div className="space-y-2 rounded-lg border border-warning/30 bg-warning-subtle p-3 text-xs text-warning-text">
            <p className="font-medium">{t('detail.selfDecision.title')}</p>
            <p>{t('detail.selfDecision.description', { min: SELF_DECISION_REASON_MIN })}</p>
            <Textarea
              aria-label={t('detail.selfDecision.label')}
              value={approveNote}
              onChange={(e) => setApproveNote(e.target.value)}
              placeholder={t('detail.selfDecision.placeholder', { min: SELF_DECISION_REASON_MIN })}
              className="text-xs"
              rows={2}
            />
          </div>
        )}
      </PinnedBody>
      <PinnedFooter className="flex-wrap max-sm:grid max-sm:grid-cols-2 max-sm:[&>:not(a,button)]:col-span-2">
        <DialogClose asChild>
          <Button size="sm" variant="ghost">
            {t('actions.close')}
          </Button>
        </DialogClose>
        {decision.kind === 'own' && <p className="mr-auto text-xs text-muted-foreground">{t('panel.decision.own')}</p>}
        {decision.kind === 'otherRole' && (
          <p className="mr-auto text-xs text-muted-foreground">{t('panel.decision.otherRole', { role: decision.requiredRole })}</p>
        )}
        <OwnConfirmNote request={detailReq} access={decision} className="mr-auto text-xs text-muted-foreground" />
        {mayOnlyReject(decision) && (
          <Button size="sm" variant="outline" className="text-danger-text hover:bg-danger-subtle" onClick={() => onReject(detailReq.id)}>
            {t('actions.reject')}
          </Button>
        )}
        {decision.kind === 'run' && !decision.expired && (
          <Button size="sm" disabled={detailReq.originHeld} onClick={() => { onRun(detailReq.id); onClose(); }}>
            <Play aria-hidden /> {t('actions.run')}
          </Button>
        )}
        {canDecide && (
          <>
            <Button size="sm" variant="outline" className="text-danger-text hover:bg-danger-subtle" onClick={() => onReject(detailReq.id)}>
              {t('actions.reject')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => onRevision(detailReq.id)}>
              {t('actions.requestEdit')}
            </Button>
            <Button
              size="sm"
              disabled={noteMissing || detailReq.originHeld}
              onClick={() => {
                onApprove(detailReq.id, noteRequired || selfDecision ? approveNote.trim() : undefined);
                onClose();
              }}
            >
              <Check aria-hidden /> {t('actions.approve')}
            </Button>
          </>
        )}
        {detailReq.status === 'NeedsRevision' && detailReq.requestedBy === currentUserId && onResubmit && (
          <Button
            size="sm"
            onClick={() => {
              onResubmit(detailReq);
              onClose();
            }}
          >
            <Pencil aria-hidden /> {t('actions.editResubmit')}
          </Button>
        )}
        {correction && (
          <Button size="sm" asChild>
            <Link to={correction.to} onClick={onClose}><Pencil aria-hidden /> {t(`actions.${correction.label}`)}</Link>
          </Button>
        )}
        {detailReq.status === 'Approved' && !isEdit && detailReq.documentId && onViewDocument && (
          <Button
            size="sm"
            onClick={() => {
              onViewDocument(detailReq);
              onClose();
            }}
          >
            <FileText aria-hidden /> {t('actions.viewDocument')}
          </Button>
        )}
      </PinnedFooter>
    </DialogContent>
  );
}
