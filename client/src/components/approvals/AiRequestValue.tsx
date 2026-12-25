/** Value line of an AIRA request in the list, where it can be approved without opening it. */
import { useTranslation } from 'react-i18next';
import type { ApprovalRequest } from '../ApprovalPanel';
import { exactRupiah, type AiRequestSummary } from './ai-request-summary';

export function AiRequestValue({ request }: { request: ApprovalRequest }) {
  const { t } = useTranslation('approvals');
  const summary = request.payload?.summary as AiRequestSummary | undefined;
  if (request.amountState !== 'rupiah' && request.amountState !== 'tanpa_nilai') {
    return request.status === 'Pending' ? <p className="text-xs text-warning-text">{t('aiTool.listUnknown')}</p> : null;
  }
  const count = summary?.peringatan.length ?? 0;
  if (!summary?.total && count === 0) return null;
  return (
    <p className="text-xs">
      {summary?.total && <span className="num font-medium text-foreground">{exactRupiah(summary.total)}</span>}
      {count > 0 && <span className="text-warning-text">{summary?.total ? ' · ' : ''}{t('aiTool.listWarnings', { count })}</span>}
    </p>
  );
}
