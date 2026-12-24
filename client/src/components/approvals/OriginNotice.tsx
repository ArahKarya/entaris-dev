/** Where a request comes from (an agent through AIRA) and what changed about that since it was made. */
import { useTranslation } from 'react-i18next';
import { AiraIcon } from '@/components/shell/AiraIcon';
import type { ApprovalRequest } from '../ApprovalPanel';
import { isAiToolApproval } from './approval-utils';

/** Codes of the server (mcp/originState.ts). */
export type OriginWarningCode = 'aira_mati' | 'token_dicabut' | 'sambungan_dicabut' | 'klien_belum_diizinkan' | 'tool_mati' | 'pengaju_nonaktif' | 'akses_dicabut' | 'baca_saja';

type OriginFields = Pick<ApprovalRequest, 'documentType' | 'via' | 'channel' | 'originWarnings' | 'originHeld'>;

export function ViaAira({ request }: { request: OriginFields }) {
  const { t } = useTranslation('approvals');
  if (request.via !== 'mcp' && !isAiToolApproval(request.documentType)) return null;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <AiraIcon size={12} /> {t('origin.submitted')}
    </span>
  );
}

export function OriginWarnings({ request }: { request: OriginFields }) {
  const { t } = useTranslation('approvals');
  const warnings = request.originWarnings ?? [];
  if (warnings.length === 0 && !request.originHeld) return null;
  // A request of a cloud client waits without any option being on (server mcp/originState.ts).
  const held = request.channel === 'cloud' ? 'heldCloud' : 'held';
  const closing = !request.originHeld ? 'note' : warnings.length > 0 ? held : 'unreadable';
  return (
    <p className="mt-1.5 rounded-md border border-warning/30 bg-warning-subtle px-2.5 py-1.5 text-xs text-warning-text">
      {warnings.map((w) => <span key={w.code} className="block font-medium">{t(`origin.${w.code}`)}</span>)}
      {t(`origin.${closing}`)}
    </p>
  );
}
