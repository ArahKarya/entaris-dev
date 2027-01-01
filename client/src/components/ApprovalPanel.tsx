import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Clock, Check, X, Eye, Pencil, FileText, Play, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import i18n from '@/i18n';
import { formatDate } from '@/lib/format';
import api from '../lib/api';
import { correctionLink } from '../lib/notificationNav';
import { cn } from '../lib/utils';
import { can } from '../lib/permissions';
import { ApprovalDetailDialog } from './approvals/ApprovalDetailDialog';
import { ApproveConfirmDialog } from './approvals/ApproveConfirmDialog';
import { AiRequestValue } from './approvals/AiRequestValue';
import { exactRupiah, type AmountState } from './approvals/ai-request-summary';
import {
  SETTLE_MS, fmtDate, fmtNum, approvalTypeLabel, approvalLabels, comesBackAfterRevision, isAiToolApproval, isForwardedRequest, pendingDocumentNote,
} from './approvals/approval-utils';
import { decisionAccess, decisionViewer, mayOnlyReject, SELF_DECISION_REASON_MIN, type DecisionAccess } from './approvals/decision-access';
import { OwnConfirmNote } from './approvals/OwnConfirmNote';
import { OriginWarnings, ViaAira, type OriginWarningCode } from './approvals/OriginNotice';
import { NoteCostLine, type NoteCost } from './approvals/NoteCostLine';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, LoadError, LoadingState, StatusBadge } from '@/components/shared';

export interface ApprovalRequest {
  id: string;
  documentType: string;
  documentId: string | null;
  documentNumber: string | null;
  /** Read by the server for the list; absent when there is none or the viewer may not see it. */
  partyName?: string;
  /** Day of the document the request is about (YYYY-MM-DD); absent like partyName, and while there is no document yet. */
  documentDate?: string;
  status: string;
  amount: number | null;
  /** AIRA requests: whether the value is known; null on requests from before it was stored. */
  amountState?: AmountState | null;
  payload?: any;
  notes: string | null;
  requestedBy: string;
  /** Role that decides the request, recorded when it was made (null: the active rule decides). */
  requiredRole?: string | null;
  requester: { fullName: string; role: string };
  approver?: { fullName: string } | null;
  rejecter?: { fullName: string } | null;
  /** 'mcp': an agent submitted it through AIRA. */
  via?: string | null;
  /** Where the agent was used; 'cloud': a client connected through OAuth. */
  channel?: string | null;
  /** On a waiting request of an agent: what changed since, and whether that holds it. */
  originWarnings?: { code: OriginWarningCode }[];
  originHeld?: boolean;
  /** 'self': the requester runs it with one press, until expiresAt. */
  confirmMode?: string | null;
  expiresAt?: string | null;
  /** While it waits for that press: an identical request of the same person, which waits too, may be recorded, or ran. */
  sameRequest?: { id: string; status: string; at: string; documentNumber: string | null };
  /** A Surat Jalan that gives goods away: its type and cost account. */
  noteCost?: NoteCost;
  decidedAt: string | null;
  createdAt: string;
}

// NeedsCheck: an AIRA run that ended without a certain answer, waiting for a person to check it (E7-R4).
// Withdrawn by the requester, Expired: an AIRA request nobody decided. One that ran before says so in its notes.
const STATUS_TABS = ['Pending', 'Approved', 'Rejected', 'NeedsRevision', 'NeedsCheck', 'Withdrawn', 'Expired'] as const;
type StatusKey = typeof STATUS_TABS[number];
const REASON_ACTION = { approve: 'approve', reject: 'reject', revision: 'requestEdit', recorded: 'alreadyRecorded', notRecorded: 'notRecorded' } as const;
const CHECK_OUTCOME = { recorded: 'sudah_tercatat', notRecorded: 'belum_tercatat' } as const;

/** Its number; an AIRA request has one of its own only once it ran. */
const documentNoteOf = (req: ApprovalRequest): string | null =>
  isAiToolApproval(req.documentType) && req.status !== 'Approved' ? null : pendingDocumentNote(req.documentNumber);

/** Party and document date, which tell requests of one type apart. As read by Entaris, not as told by an agent. */
function aboutRequest(req: ApprovalRequest): string {
  const isAi = isAiToolApproval(req.documentType);
  const date: unknown = isAi ? req.payload?.summary?.tanggal : req.documentDate ?? (req.documentId ? null : req.payload?.date);
  const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : null;
  return [isAi ? req.payload?.summary?.pihak : req.partyName, day && i18n.t('approvals:panel.documentDate', { date: formatDate(day) })].filter(Boolean).join(' · ');
}

interface Props {
  documentType?: string | string[]; // undefined = semua tipe
  onResubmit?: (req: ApprovalRequest) => void;
  /** Document types onResubmit can reopen (undefined = every type the panel lists). */
  resubmitTypes?: readonly string[];
  onViewDocument?: (req: ApprovalRequest) => void;
  // Deep-link dari notifikasi: id pengajuan yg langsung dibuka detailnya.
  focusRequestId?: string;
  onFocusHandled?: () => void;
}

/**
 * Reusable approval panel. Decisions need the approvals edit right and approval.decide, and never
 * show on one's own request (a super-admin decides it with a reason) or on a request waiting for
 * another role (E7-R2, decision-access.ts). A request with confirmMode `self` has Jalankan for its
 * requester instead, and only Tolak for a decider; the requester can edit and resubmit a request that
 * needs revision.
 */
export default function ApprovalPanel({ documentType, onResubmit, resubmitTypes, onViewDocument, focusRequestId, onFocusHandled }: Props) {
  const { t } = useTranslation('approvals');
  const qc = useQueryClient();
  const viewer = useMemo(() => decisionViewer(), []);
  const currentUserId = viewer.userId;
  const accessOf = (req: ApprovalRequest): DecisionAccess => decisionAccess(req, viewer);
  const isSelf = (req: ApprovalRequest | null): boolean => !!req && ['selfWithReason', 'run'].includes(accessOf(req).kind);

  const [status, setStatus] = useState<StatusKey>('Pending');
  const resubmitFor = (req: ApprovalRequest | null) =>
    req && (!resubmitTypes || resubmitTypes.includes(req.documentType)) ? onResubmit : undefined;
  const correctionFor = (req: ApprovalRequest | null) => (req?.requestedBy === currentUserId ? correctionLink(req) : null);
  const [detailReq, setDetailReq] = useState<ApprovalRequest | null>(null);
  const [withdrawing, setWithdrawing] = useState<ApprovalRequest | null>(null);
  const mayWithdraw = (req: ApprovalRequest): boolean =>
    req.requestedBy === currentUserId && (req.status === 'Pending' || req.status === 'NeedsRevision') && can('approvals', 'edit');
  // `self`: a super-admin deciding their own request; the reason is required and approving asks for it too.
  // `closes`: asking for an edit ends this request, because its type cannot be sent in again.
  const [reasonModal, setReasonModal] = useState<{ mode: 'approve' | 'reject' | 'revision' | 'recorded' | 'notRecorded'; id: string; self: boolean; closes?: boolean } | null>(null);

  // Approving from the list asks first, about the request as it was when clicked.
  const [approving, setApproving] = useState<ApprovalRequest | null>(null);
  const contextId = detailReq?.id ?? approving?.id;

  // Detail pendukung dialog: STT sumber per baris + lampiran pengajuan & STT.
  const { data: detailCtx, isLoading: detailCtxLoading } = useQuery<any>({
    queryKey: ['approval-request-context', contextId],
    queryFn: async () => (await api.get(`/approvals/requests/${contextId}/context`)).data,
    enabled: !!contextId,
    staleTime: 30 * 1000,
  });

  // Deep-link: ambil pengajuan spesifik & buka detailnya langsung (sekali saja).
  const focusHandledRef = useRef<string | null>(null);
  const { data: focusReq } = useQuery<ApprovalRequest>({
    queryKey: ['approval-request', focusRequestId],
    queryFn: async () => (await api.get(`/approvals/requests/${focusRequestId}`)).data,
    enabled: !!focusRequestId && focusHandledRef.current !== focusRequestId,
    retry: false,
    gcTime: 0, // its status may have changed when it is opened again
  });
  useEffect(() => {
    if (!focusRequestId) focusHandledRef.current = null; // the same link opens it again
    if (focusReq && focusRequestId && focusHandledRef.current !== focusRequestId) {
      focusHandledRef.current = focusRequestId;
      setStatus((focusReq.status as StatusKey) ?? 'Pending');
      setDetailReq(focusReq);
      onFocusHandled?.();
    }
  }, [focusReq, focusRequestId, onFocusHandled]);

  const { data: requests = [], isLoading, isLoadingError, error: listError, refetch } = useQuery<ApprovalRequest[]>({
    queryKey: ['approval-requests', Array.isArray(documentType) ? documentType.join('+') : documentType ?? 'all', status],
    queryFn: async () => {
      const all: ApprovalRequest[] = (await api.get('/approvals/requests', { params: { status } })).data;
      const arr = Array.isArray(all) ? all : [];
      const types = documentType ? ([] as string[]).concat(documentType) : null;
      return types ? arr.filter((r) => types.includes(r.documentType)) : arr;
    },
    refetchInterval: 30000,
  });

  // Party and item names come from the context endpoint (resolved server-side from payload ids),
  // so the dialog does not depend on capped client-side lookup lists.
  const { partyName, itemName, itemUnit } = approvalLabels(detailCtx, detailCtxLoading);

  // Name maps untuk perkaya detail (gudang, mesin) - payload simpan id.
  const { data: warehouseMap = {} } = useQuery<Record<string, string>>({
    queryKey: ['warehouses-namemap'],
    queryFn: async () => {
      const raw = (await api.get('/warehouses')).data;
      const list: any[] = Array.isArray(raw) ? raw : (raw?.data ?? []);
      const m: Record<string, string> = {};
      for (const w of list) m[w.id] = w.code ? `${w.code} · ${w.name}` : w.name;
      return m;
    },
    staleTime: 5 * 60 * 1000,
  });
  const { data: machineMap = {} } = useQuery<Record<string, string>>({
    queryKey: ['machines-namemap'],
    queryFn: async () => {
      const raw = (await api.get('/inventory/machines')).data;
      const list: any[] = Array.isArray(raw) ? raw : (raw?.data ?? []);
      const m: Record<string, string> = {};
      for (const mc of list) m[mc.id] = mc.code ? `${mc.code} · ${mc.name}` : mc.name;
      return m;
    },
    staleTime: 5 * 60 * 1000,
  });

  const invalidateAll = () => {
    qc.invalidateQueries({ queryKey: ['approval-requests'] });
    qc.invalidateQueries({ queryKey: ['purchase-invoices'] });
    qc.invalidateQueries({ queryKey: ['production-runs'] });
    qc.invalidateQueries({ queryKey: ['inventory-items'] });
    qc.invalidateQueries({ queryKey: ['stock-movements'] });
    // Approving a sales return, a Surat Jalan or a closed remainder changes these pages too.
    qc.invalidateQueries({ queryKey: ['sales-returns'] });
    qc.invalidateQueries({ queryKey: ['sales-invoices'] });
    qc.invalidateQueries({ queryKey: ['sales-invoice-detail'] });
    qc.invalidateQueries({ queryKey: ['delivery-orders'] });
    qc.invalidateQueries({ queryKey: ['delivery-orders-pending'] });
  };

  // After a one-press decision the next request moves up: its buttons wait after the list is read again.
  const [settling, setSettling] = useState(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  const settle = async () => {
    clearTimeout(settleTimer.current);
    setSettling(true);
    await qc.invalidateQueries({ queryKey: ['approval-requests'] });
    settleTimer.current = setTimeout(() => setSettling(false), SETTLE_MS);
  };

  const failedRun = (e: unknown, fallback: string) => {
    const answer = (e as { response?: { data?: { error?: string; code?: string } } })?.response?.data;
    if (answer?.code === 'AIRA_NEEDS_CHECK') {
      toast.warning(t('panel.toast.needsCheck'));
      invalidateAll();
      return;
    }
    toast.error(answer?.error || fallback);
  };

  const approveMut = useMutation({
    // A list click approves without a note; the detail dialog passes one when the match needs it (E5-R11).
    mutationFn: async (arg: string | { id: string; notes: string }) => {
      const { id, notes } = typeof arg === 'string' ? { id: arg, notes: '' } : arg;
      return (await api.post(`/approvals/requests/${id}/approve`, { notes })).data;
    },
    onSuccess: (data: any) => {
      if (data?.forwardedTo) toast.warning(t('panel.toast.forwarded'));
      else toast.success(data?.createdDocument ? t('panel.toast.approvedWithDocument', { number: data.createdDocument.number }) : t('panel.toast.approved'));
      if (data?.message) toast.warning(data.message);
      invalidateAll();
    },
    onError: (e: any) => failedRun(e, t('panel.toast.approveFailed')),
    // Also after a refusal: somebody else may have decided it.
    onSettled: () => { void settle(); },
  });

  const runMut = useMutation({
    mutationFn: async (id: string) => (await api.post(`/approvals/requests/${id}/confirm`)).data,
    onSuccess: (data: { docNumber?: string; forwardedTo?: string }) => {
      if (data?.forwardedTo) toast.warning(t('panel.toast.runForwarded'));
      else toast.success(data?.docNumber ? t('panel.toast.ranWithDocument', { number: data.docNumber }) : t('panel.toast.ran'));
      invalidateAll();
    },
    onError: (e) => failedRun(e, t('panel.toast.runFailed')),
    // Reads the list again after a refusal too: it can have ended the request (a rule now leaves it to another role).
    onSettled: () => { void settle(); },
  });

  const resolveCheckMut = useMutation({
    mutationFn: async ({ id, ...answer }: { id: string; outcome: 'sudah_tercatat' | 'belum_tercatat'; notes?: string }) =>
      (await api.post(`/approvals/requests/${id}/resolve-check`, answer)).data,
    onSuccess: (data: { status?: string; forwardedTo?: string }) => {
      if (data?.forwardedTo) toast.warning(t('panel.toast.forwarded'));
      else toast.success(t(data?.status === 'Approved' ? 'panel.toast.resolvedRecorded' : 'panel.toast.resolvedNotRecorded'));
      invalidateAll();
    },
    onError: (e: unknown) => toast.error((e as { response?: { data?: { error?: string } } })?.response?.data?.error || t('panel.toast.resolveFailed')),
    onSettled: () => { void settle(); },
  });

  const rejectMut = useMutation({
    mutationFn: async ({ id, notes }: { id: string; notes: string }) => (await api.post(`/approvals/requests/${id}/reject`, { notes })).data,
    onSuccess: (data: { alreadyRan?: boolean; message?: string }) => {
      if (data?.alreadyRan && data.message) toast.warning(`${t('panel.toast.rejected')} ${data.message}`);
      else toast.success(t('panel.toast.rejected'));
      invalidateAll();
    },
    onError: (e: any) => toast.error(e?.response?.data?.error || t('panel.toast.rejectFailed')),
  });

  const revisionMut = useMutation({
    mutationFn: async ({ id, notes }: { id: string; notes: string }) => (await api.post(`/approvals/requests/${id}/request-revision`, { notes })).data,
    onSuccess: (data: { newRequestNeeded?: boolean }) => {
      toast.success(t(data?.newRequestNeeded ? 'panel.toast.revisionClosed' : 'panel.toast.revisionRequested'));
      invalidateAll();
    },
    onError: (e: any) => toast.error(e?.response?.data?.error || t('panel.toast.revisionFailed')),
  });

  const withdrawMut = useMutation({
    mutationFn: async (id: string) => (await api.post(`/approvals/requests/${id}/withdraw`, {})).data,
    onSuccess: (data: { alreadyRan?: boolean; message?: string }) => {
      if (data?.alreadyRan && data.message) toast.warning(`${t('panel.toast.withdrawn')} ${data.message}`);
      else toast.success(t('panel.toast.withdrawn'));
      invalidateAll();
    },
    onError: (e: unknown) => toast.error((e as { response?: { data?: { error?: string } } })?.response?.data?.error || t('panel.toast.withdrawFailed')),
  });

  const submitReason = (txt: string) => {
    if (!reasonModal) return;
    if (reasonModal.mode === 'approve') approveMut.mutate({ id: reasonModal.id, notes: txt });
    else if (reasonModal.mode === 'reject') rejectMut.mutate({ id: reasonModal.id, notes: txt });
    else if (reasonModal.mode === 'revision') revisionMut.mutate({ id: reasonModal.id, notes: txt });
    else resolveCheckMut.mutate({ id: reasonModal.id, outcome: CHECK_OUTCOME[reasonModal.mode], notes: txt });
    setReasonModal(null); setDetailReq(null);
  };

  const approveFromList = async (id: string) => {
    try {
      await approveMut.mutateAsync(id);
    } catch (e) {
      // It ran without a certain answer and moved to Perlu Cek: nothing left to ask about.
      if ((e as { response?: { data?: { code?: string } } })?.response?.data?.code !== 'AIRA_NEEDS_CHECK') throw e;
    }
  };

  // The server asks a super-admin for a reason on their own request here too.
  const resolveCheck = (req: ApprovalRequest, mode: 'recorded' | 'notRecorded') => {
    if (viewer.superAdmin && req.requestedBy === currentUserId) setReasonModal({ mode, id: req.id, self: true });
    else resolveCheckMut.mutate({ id: req.id, outcome: CHECK_OUTCOME[mode] });
  };

  const reasonDescription = (modal: NonNullable<typeof reasonModal>): string => {
    const closes = modal.closes ? t('panel.reasonDialog.revisionClosesDescription') : null;
    const self = modal.self ? t('panel.reasonDialog.selfDescription', { min: SELF_DECISION_REASON_MIN }) : null;
    return [closes, self].filter(Boolean).join(' ') || t(`panel.reasonDialog.${modal.mode}Description`);
  };

  const busy = approveMut.isPending || runMut.isPending || rejectMut.isPending || revisionMut.isPending || resolveCheckMut.isPending || withdrawMut.isPending;

  return (
    <div className="space-y-3">
      {/* Status filter (segmented) */}
      <div
        role="group"
        aria-label={t('panel.statusFilter')}
        className="grid w-full grid-cols-3 gap-1 rounded-md bg-muted p-1 text-muted-foreground sm:inline-flex sm:w-auto"
      >
        {STATUS_TABS.map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={status === key}
            onClick={() => setStatus(key)}
            className={cn(
              'inline-flex h-7 items-center justify-center rounded-sm px-1.5 text-[13px] font-medium whitespace-nowrap transition-colors hover:text-foreground sm:px-3 sm:text-sm',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              status === key && 'bg-card text-foreground shadow-[var(--shadow-1)]',
            )}
          >
            {t(`status.${key}`)}
          </button>
        ))}
      </div>

      {/* List */}
      {isLoading ? (
        <LoadingState className="rounded-lg border border-border bg-card py-10" label={t('panel.loading')} />
      ) : isLoadingError ? (
        <LoadError error={listError} onRetry={() => void refetch()} compact className="rounded-lg border border-border bg-card" />
      ) : requests.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-card px-4 py-10 text-center">
          <Clock className="size-5 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium text-foreground">{t('panel.emptyTitle', { status: t(`status.${status}`) })}</p>
          <p className="text-sm text-muted-foreground">{t('panel.emptyDescription')}</p>
        </div>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card" aria-label={t('panel.listLabel')}>
          {requests.map((req) => {
            const ownNeedsRevision = req.status === 'NeedsRevision' && req.requestedBy === currentUserId;
            const docLabel = approvalTypeLabel(req.documentType);
            const isAi = isAiToolApproval(req.documentType);
            const access = req.status === 'Pending' ? accessOf(req) : null;
            const self = access?.kind === 'selfWithReason';
            const correction = correctionFor(req);
            return (
              <li key={req.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium text-foreground">{docLabel}</span>
                    <StatusBadge status={req.status} docType="approval" {...(isForwardedRequest(req) ? { label: t('aiTool.forwardedStatus'), tone: 'warning' as const } : {})} />
                    <ViaAira request={req} />
                    {documentNoteOf(req) && <span className="num text-xs text-muted-foreground">{documentNoteOf(req)}</span>}
                  </div>
                  <p className="text-sm">
                    <span className={cn('font-semibold text-foreground', isAi ? 'break-words' : 'num')}>
                      {isAi
                        ? req.payload?.confirm || req.payload?.tool || req.documentType
                        : req.amount == null ? '-' : req.documentType === 'ProductionRun' || req.documentType === 'ProductionRunEdit'
                          ? t('panel.amountKgInput', { value: fmtNum(Number(req.amount ?? 0)) })
                          : exactRupiah(String(req.amount))}
                    </span>
                    {req.approver && (
                      <span className="ml-2 inline-flex items-center gap-1 text-success-text">
                        <Check className="size-3.5" aria-hidden /> {req.approver.fullName}
                      </span>
                    )}
                  </p>
                  {isAi && <AiRequestValue request={req} />}
                  {aboutRequest(req) && <p className="text-sm break-words text-foreground">{aboutRequest(req)}</p>}
                  {req.noteCost && <NoteCostLine noteCost={req.noteCost} className="text-sm text-foreground" />}
                  <p className="text-xs text-muted-foreground">
                    {t('panel.requestedBy', { name: req.requester.fullName, role: req.requester.role })} · <span className="num">{fmtDate(req.createdAt)}</span>
                  </p>
                  {access?.kind === 'own' && <p className="text-xs text-muted-foreground">{t('panel.decision.own')}</p>}
                  {access?.kind === 'otherRole' && (
                    <p className="text-xs text-muted-foreground">{t('panel.decision.otherRole', { role: access.requiredRole })}</p>
                  )}
                  <OwnConfirmNote request={req} access={access} className="text-xs text-muted-foreground" />
                  <OriginWarnings request={req} />
                  {/* Reason (reject / revision) */}
                  {(req.status === 'Rejected' || req.status === 'NeedsRevision') && req.notes && (
                    <p className="mt-1.5 rounded-md border border-warning/30 bg-warning-subtle px-2.5 py-1.5 text-xs text-warning-text">
                      <span className="font-medium">{req.status === 'Rejected' ? t('reason.rejected') : t('reason.revision')}</span> {req.notes}
                    </p>
                  )}
                  {ownNeedsRevision && !comesBackAfterRevision(req.documentType) && <p className="text-xs text-muted-foreground">{t('panel.closedTypeHint')}</p>}
                  {req.status === 'NeedsCheck' && (
                    <p className="mt-1.5 rounded-md border border-danger/30 bg-danger-subtle px-2.5 py-1.5 text-xs text-danger-text">
                      {t('panel.needsCheckHint')}
                      {req.payload?.lastError && <span className="mt-0.5 block text-muted-foreground">{String(req.payload.lastError)}</span>}
                    </p>
                  )}
                </div>
                <div className="grid shrink-0 grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:justify-end">
                  <Button size="sm" variant="outline" onClick={() => setDetailReq(req)} aria-label={t('panel.detailAria', { type: docLabel })}>
                    <Eye aria-hidden /> {t('actions.detail')}
                  </Button>
                  {access?.kind === 'run' && !access.expired && (
                    <Button size="sm" onClick={() => runMut.mutate(req.id)} disabled={busy || settling || req.originHeld} loading={runMut.isPending && runMut.variables === req.id}>
                      {!(runMut.isPending && runMut.variables === req.id) && <Play aria-hidden />} {t('actions.run')}
                    </Button>
                  )}
                  {mayOnlyReject(access) && (
                    <Button size="sm" variant="outline" onClick={() => setReasonModal({ mode: 'reject', id: req.id, self: isSelf(req) })} disabled={busy} className="text-danger-text hover:bg-danger-subtle">
                      <X aria-hidden /> {t('actions.reject')}
                    </Button>
                  )}
                  {(access?.kind === 'decide' || self) && (
                    <>
                      <Button
                        size="sm"
                        onClick={() => (self ? setReasonModal({ mode: 'approve', id: req.id, self }) : setApproving(req))}
                        disabled={busy || req.originHeld}
                        loading={approveMut.isPending && approveMut.variables === req.id}
                      >
                        {!(approveMut.isPending && approveMut.variables === req.id) && <Check aria-hidden />} {t('actions.approve')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setReasonModal({ mode: 'revision', id: req.id, self, closes: !comesBackAfterRevision(req.documentType) })}
                        disabled={busy}
                      >
                        <Pencil aria-hidden /> {t('actions.requestEdit')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setReasonModal({ mode: 'reject', id: req.id, self })}
                        disabled={busy}
                        className="text-danger-text hover:bg-danger-subtle"
                      >
                        <X aria-hidden /> {t('actions.reject')}
                      </Button>
                    </>
                  )}
                  {viewer.mayDecide && req.status === 'NeedsCheck' && (
                    <>
                      <Button size="sm" variant="outline" onClick={() => resolveCheck(req, 'recorded')} disabled={busy || settling}>
                        <Check aria-hidden /> {t('actions.alreadyRecorded')}
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => resolveCheck(req, 'notRecorded')} disabled={busy || settling}>
                        <X aria-hidden /> {t('actions.notRecorded')}
                      </Button>
                    </>
                  )}
                  {ownNeedsRevision && resubmitFor(req) && (
                    <Button size="sm" onClick={() => resubmitFor(req)?.(req)}>
                      <Pencil aria-hidden /> {t('actions.editResubmit')}
                    </Button>
                  )}
                  {correction && (
                    <Button size="sm" asChild>
                      <Link to={correction.to}><Pencil aria-hidden /> {t(`actions.${correction.label}`)}</Link>
                    </Button>
                  )}
                  {mayWithdraw(req) && (
                    <Button size="sm" variant="outline" onClick={() => setWithdrawing(req)} disabled={busy}>
                      <Undo2 aria-hidden /> {t('actions.withdraw')}
                    </Button>
                  )}
                  {req.status === 'Approved' && req.documentId && onViewDocument && (
                    <Button size="sm" variant="outline" onClick={() => onViewDocument(req)}>
                      <FileText aria-hidden /> {t('actions.viewDocument')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* Reason dialog (Tolak / Minta Edit; Setuju on a super-admin's own request): reason required,
          min 5 characters, or SELF_DECISION_REASON_MIN on one's own request (recorded in the audit trail). */}
      <ConfirmDialog
        open={reasonModal !== null}
        onOpenChange={(open) => !open && setReasonModal(null)}
        tone={reasonModal?.mode === 'reject' ? 'danger' : 'default'}
        title={t(`panel.reasonDialog.${reasonModal?.closes ? 'revisionCloses' : reasonModal?.mode ?? 'reject'}Title`)}
        description={reasonModal ? reasonDescription(reasonModal) : t('panel.reasonDialog.rejectDescription')}
        confirmLabel={t(`actions.${REASON_ACTION[reasonModal?.mode ?? 'reject']}`)}
        requireReason={{
          label: reasonModal?.self ? t('panel.reasonDialog.selfReasonLabel', { min: SELF_DECISION_REASON_MIN }) : t('panel.reasonDialog.reasonLabel'),
          minLength: reasonModal?.self ? SELF_DECISION_REASON_MIN : 5,
          placeholder: t(`panel.reasonDialog.${reasonModal?.mode ?? 'reject'}Placeholder`),
        }}
        loading={busy}
        onConfirm={(reason) => submitReason(reason ?? '')}
      />

      <ApproveConfirmDialog
        request={approving}
        context={detailCtx}
        contextLoading={detailCtxLoading}
        onClose={() => setApproving(null)}
        onApprove={approveFromList}
      />

      <ConfirmDialog
        open={withdrawing !== null}
        onOpenChange={(open) => !open && setWithdrawing(null)}
        title={t('panel.withdrawDialog.title')}
        description={t('panel.withdrawDialog.description', { type: withdrawing ? approvalTypeLabel(withdrawing.documentType) : '' })}
        confirmLabel={t('actions.withdraw')}
        onConfirm={() => (withdrawing ? withdrawMut.mutateAsync(withdrawing.id) : undefined)}
      />

      <ApprovalDetailDialog
        request={detailReq}
        onClose={() => setDetailReq(null)}
        decision={detailReq?.status === 'Pending' ? accessOf(detailReq) : { kind: 'none' }}
        currentUserId={currentUserId}
        detailCtx={detailCtx}
        detailCtxLoading={detailCtxLoading}
        partyName={partyName}
        warehouseMap={warehouseMap}
        machineMap={machineMap}
        itemName={itemName}
        itemUnit={itemUnit}
        onResubmit={resubmitFor(detailReq)}
        correction={correctionFor(detailReq)}
        onViewDocument={onViewDocument}
        onReject={(id) => setReasonModal({ mode: 'reject', id, self: isSelf(detailReq) })}
        onRevision={(id) => setReasonModal({ mode: 'revision', id, self: isSelf(detailReq), closes: !!detailReq && !comesBackAfterRevision(detailReq.documentType) })}
        onRun={(id) => runMut.mutate(id)}
        onApprove={(id, notes) => approveMut.mutate(notes ? { id, notes } : id)}
      />
    </div>
  );
}
