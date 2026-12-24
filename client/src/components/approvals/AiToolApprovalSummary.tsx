/** Ringkasan pengajuan dari agen AIRA (documentType `ai_tool:<nama>`): apa yang diminta, siapa, lewat mana. */
import { Trans, useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AiraIcon } from '@/components/shell/AiraIcon';

interface AiToolPayload {
  tool?: string;
  args?: Record<string, unknown>;
  confirm?: string;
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

/** `ownRun`: the requester runs it themselves instead of having it approved. */
export function AiToolApprovalSummary({ payload, status, ownRun = false }: { payload: Record<string, unknown> | null | undefined; status: string; ownRun?: boolean }) {
  const { t } = useTranslation('approvals');
  const p = (payload ?? {}) as AiToolPayload;
  const args = p.args ?? {};
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2 rounded-lg border border-border bg-muted px-3 py-2.5">
        <AiraIcon size={16} className="mt-0.5" />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium text-foreground">{p.confirm || p.tool || t('aiTool.fallbackTitle')}</p>
          <p className="text-xs text-muted-foreground">
            <Trans
              t={t}
              i18nKey="aiTool.meta"
              values={{
                tool: p.tool ?? '—',
                risk: p.risk ?? '—',
                actor: p.actor?.name ?? '—',
                position: p.actor?.jabatan ? t('aiTool.position', { position: p.actor.jabatan }) : '',
                channel: p.channel ?? 'MCP',
                token: p.tokenName ? t('aiTool.token', { name: p.tokenName }) : '',
              }}
              components={{ code: <span className="font-mono" /> }}
            />
          </p>
        </div>
      </div>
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
      <div>
        <p className="mb-1.5 text-xs font-semibold text-foreground">{t('aiTool.arguments')}</p>
        <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-xs text-foreground">
          {JSON.stringify(args, null, 2)}
        </pre>
      </div>
      <p className="text-xs text-muted-foreground">
        {t(ownRun ? 'aiTool.ownRunNote' : 'aiTool.runNote', { actor: p.actor?.name ?? t('aiTool.requesterFallback') })}
      </p>
    </div>
  );
}
