/** The question before a request is approved from the list: its kind, party and amount, as of the click. */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared';
import type { ApprovalRequest } from '../ApprovalPanel';
import { warningText, type AiRequestSummary } from './ai-request-summary';
import { approvalTypeLabel, isAiToolApproval, requestValue } from './approval-utils';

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

const TYPES_WITHOUT_PARTY: readonly string[] = ['ProductionRun', 'ProductionRunEdit'];

export function ApproveConfirmDialog({ request, context, contextLoading, onClose, onApprove }: Props) {
  const { t } = useTranslation('approvals');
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
      confirmDisabled={contextLoading}
      onConfirm={() => (request ? onApprove(request.id) : undefined)}
    >
      {request && (
        <dl className="grid gap-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
          <Row label={t('panel.approveDialog.kind')}>
            <span>{approvalTypeLabel(request.documentType)}</span>
            {agentText && <span className="block break-words font-normal">{String(agentText)}</span>}
            {request.documentNumber && <span className="num block font-normal text-muted-foreground">{request.documentNumber}</span>}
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
