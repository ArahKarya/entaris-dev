/** Ringkasan pengajuan dari agen AIRA (documentType `ai_tool:<nama>`): apa yang diminta, siapa, lewat mana. */
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AiraIcon } from '@/components/shell/AiraIcon';
import { ScrollRegion } from '../dashboard-kit/ScrollRegion';
import AttachmentPreview from '../AttachmentPreview';
import { AiRequestContent } from './AiRequestContent';
import { LineComparisonView, type LineComparison } from './LineComparisonView';
import { sourcePath, type AiRequestSummary, type AmountState } from './ai-request-summary';

interface AiToolPayload {
  tool?: string;
  args?: Record<string, unknown>;
  confirm?: string;
  /** Absent on requests from before 13.A1a. */
  summary?: AiRequestSummary;
  actor?: { name?: string; role?: string; jabatan?: string | null };
  tokenName?: string;
  channel?: string | null;
  risk?: string;
  lastError?: string;
  /** The AIRA guard option that made this request. */
  hanya_orang?: string;
  /** 202: the route made a request for the document (`approvalId`) instead of the document. */
  result?: { status?: number; at?: string; approvalId?: string };
}

interface Props {
  payload: Record<string, unknown> | null | undefined;
  status: string;
  amountState?: AmountState | null;
  /** Request with files of its own; absent when it has none. */
  attachmentsOf?: string;
  /** The requester runs it themselves instead of having it approved. */
  ownRun?: boolean;
  /** Per argument what the record holds now ('' = empty); absent for a call that changes no record. */
  present?: Record<string, string>;
  /** The lines of the document now and as requested. */
  lineComparison?: LineComparison;
}

function Notices({ payload: p, status }: { payload: AiToolPayload; status: string }) {
  const { t } = useTranslation('approvals');
  return (
    <>
      {p.hanya_orang === 'tahan_sesudah_tak_pasti' && status === 'Pending' && (
        <p className="rounded-md border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-text">{t('aiTool.heldAfterUncertain')}</p>
      )}
      {p.lastError && status === 'Pending' && (
        <p role="alert" className="rounded-md border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-text">
          <span className="font-medium">{t('aiTool.lastError')}</span> {p.lastError}
        </p>
      )}
      {p.result?.status === 202 && status === 'Approved' && (
        <p className="rounded-md border border-warning/30 bg-warning-subtle px-3 py-2 text-xs text-warning-text">
          {t('aiTool.forwarded')}{' '}
          {p.result.approvalId && (
            <Link className="font-medium underline underline-offset-4" to={`/approvals?request=${p.result.approvalId}`}>{t('aiTool.openForwarded')}</Link>
          )}
        </p>
      )}
    </>
  );
}

/** Tool, token and the raw arguments. Open when nothing above tells the approver the whole content. */
function TechnicalDetails({ payload: p, open }: { payload: AiToolPayload; open: boolean }) {
  const { t } = useTranslation('approvals');
  return (
    <details open={open} className="rounded-lg border border-border px-3 py-2 text-xs">
      <summary className="cursor-pointer font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{t('aiTool.technical')}</summary>
      <p className="mt-2 break-words text-muted-foreground">
        Tool <span className="font-mono">{p.tool ?? '—'}</span> ({p.risk ?? '—'}){p.tokenName ? t('aiTool.token', { name: p.tokenName }) : ''}
      </p>
      <ScrollRegion label={t('aiTool.arguments')} className="mt-2 max-h-64 overflow-auto border border-border bg-card p-3">
        <pre className="font-mono text-foreground">{JSON.stringify(p.args ?? {}, null, 2)}</pre>
      </ScrollRegion>
    </details>
  );
}

export function AiToolApprovalSummary({ payload, status, amountState, attachmentsOf, ownRun = false, present, lineComparison }: Props) {
  const { t } = useTranslation('approvals');
  const p = (payload ?? {}) as AiToolPayload;
  const { summary } = p;
  const state = amountState ?? 'tidak_diketahui';
  const source = sourcePath(p.tool, p.args ?? {});
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2 rounded-lg border border-border bg-muted px-3 py-2.5">
        <AiraIcon size={16} className="mt-0.5 shrink-0" />
        <div className="min-w-0 space-y-1 break-words">
          <p className="text-sm font-medium text-foreground">{p.confirm || p.tool || t('aiTool.fallbackTitle')}</p>
          <p className="text-xs text-muted-foreground">
            {t('aiTool.meta', { actor: p.actor?.name ?? '—', position: p.actor?.jabatan ? t('aiTool.position', { position: p.actor.jabatan }) : '', channel: p.channel ?? 'MCP' })}
          </p>
        </div>
      </div>
      <Notices payload={p} status={status} />
      {summary && <AiRequestContent summary={summary} amountState={state} present={present} />}
      {lineComparison && <LineComparisonView comparison={lineComparison} />}
      {source && (
        <p className="text-xs">
          <Link className="font-medium text-foreground underline underline-offset-4" to={source.to}>{t(`aiTool.source.${source.key}`)}</Link>
          {summary?.lampiran !== undefined && <span className="text-muted-foreground"> · {t('aiTool.attachmentCount', { count: summary.lampiran })}</span>}
        </p>
      )}
      {attachmentsOf && (
        <div className="text-xs">
          <p className="mb-1.5 font-semibold text-foreground">{t('aiTool.attachments')}</p>
          <AttachmentPreview referenceType="approval_request" referenceId={attachmentsOf} canDelete={false} />
        </div>
      )}
      <TechnicalDetails payload={p} open={!summary || state === 'tidak_diketahui'} />
      <p className="text-xs text-muted-foreground">
        {t(ownRun ? 'aiTool.ownRunNote' : 'aiTool.runNote', { actor: p.actor?.name ?? t('aiTool.requesterFallback') })}
      </p>
    </div>
  );
}
