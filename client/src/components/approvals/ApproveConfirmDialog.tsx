/** The question before a request is approved from the list: its kind, party and amount, as of the click. */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared';
import type { ApprovalRequest } from '../ApprovalPanel';
import { warningText, type AiRequestSummary } from './ai-request-summary';
import { SETTLE_MS, approvalTypeLabel, isAiToolApproval, pendingDocumentNote, requestValue } from './approval-utils';

interface PartyContext {
  /** Party of the request, or of the document it is about. */
  partyName?: string | null;
  salesReturn?: { customerName?: string | null } | null;
}

interface Props {
  request: ApprovalRequest | null;
  context: PartyContext | null | undefined;
  contextLoading: boolean;
  onClose: () => void;
  onApprove: (id: string) => Promise<unknown>;
}

/** Documents without a Customer or Supplier: no party row, rather than "party unknown" (screen check L6). */
const TYPES_WITHOUT_PARTY: readonly string[] = ['ProductionRun', 'ProductionRunEdit', 'StockOpname'];

export function ApproveConfirmDialog({ request, context, contextLoading, onClose, onApprove }: Props) {
  const { t } = useTranslation('approvals');
  // On a phone the button can open right over the list button just pressed: a second tap must not approve unread.
  const requestId = request?.id;
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!requestId) return;
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => {
      clearTimeout(timer);
      setSettled(false);
    };
  }, [requestId]);

  const documentNote = request ? pendingDocumentNote(request.documentNumber) : null;
  const isAi = !!request && isAiToolApproval(request.documentType);
  const summary = isAi ? (request.payload?.summary as AiRequestSummary | undefined) : undefined;
  const party = summary?.pihak ?? context?.partyName ?? context?.salesReturn?.customerName;
  const value = request ? requestValue(request) : null;
  const agentText = isAi ? request.payload?.confirm || request.payload?.tool : null;

  return (
    <ConfirmDialog
      open={request !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t('panel.approveDialog.title')}
      description={t('panel.approveDialog.description')}
      confirmLabel={t('actions.approve')}
      confirmDisabled={contextLoading || !settled}
      onConfirm={() => (request ? onApprove(request.id) : undefined)}
    >
      {request && (
        <dl className="grid grid-cols-[minmax(0,1fr)] gap-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
          <Row label={t('panel.approveDialog.kind')}>
            <span>{approvalTypeLabel(request.documentType)}</span>
            {agentText && <span className="block break-words font-normal">{String(agentText)}</span>}
            {documentNote && <span className="block break-words tabular-nums font-normal text-muted-foreground">{documentNote}</span>}
          </Row>
          {!TYPES_WITHOUT_PARTY.includes(request.documentType) && (
            <Row label={t('panel.approveDialog.party')}>
              {party ? <span className="break-words">{party}</span> : <span className="text-warning-text">{t(contextLoading ? 'panel.approveDialog.partyLoading' : 'panel.approveDialog.partyUnknown')}</span>}
            </Row>
          )}
          <Row label={t('panel.approveDialog.amount')}>
            {value?.kind === 'known' && <span className="num">{value.text}</span>}
            {value?.kind === 'none' && <span>{t('aiTool.amountState.tanpa_nilai')}</span>}
            {value?.kind === 'unknown' && (
              <span className="text-warning-text">
                {t('panel.approveDialog.amountUnknown')}
                <span className="block font-normal">{t('panel.approveDialog.amountUnknownHint')}</span>
              </span>
            )}
          </Row>
          <Row label={t('panel.approveDialog.requester')}>{request.requester.fullName}</Row>
          {summary && summary.peringatan?.length > 0 && (
            <Row label={t('panel.approveDialog.warnings')}>
              <ul className="font-normal text-warning-text">
                {summary.peringatan.map((warning) => <li key={warning.code}>{warningText(warning)}</li>)}
              </ul>
            </Row>
          )}
        </dl>
      )}
    </ConfirmDialog>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 font-medium text-foreground">{children}</dd>
    </div>
  );
}
