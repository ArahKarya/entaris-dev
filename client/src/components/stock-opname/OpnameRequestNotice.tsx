/** Where the last approval request of a draft stands. */
import { useTranslation } from 'react-i18next';
import { formatDate } from '@/lib/format';
import type { OpnameDraft } from './opnameDraftCount';

export function OpnameRequestNotice({ draft }: { draft: Pick<OpnameDraft, 'pengajuan' | 'status' | 'versi'> }) {
  const { t } = useTranslation('stockCount');
  const request = draft.pengajuan;
  if (draft.status !== 'Draft' || !request || (request.status !== 'Pending' && request.status !== 'Rejected')) return null;
  const waiting = request.status === 'Pending';
  return (
    <span className="block text-xs break-words text-warning-text">
      {waiting
        ? t(request.versi === draft.versi ? 'request.waiting' : 'request.waitingOlder', { date: formatDate(request.createdAt), versi: request.versi })
        : t('request.rejected', { reason: request.notes || '—' })}
    </span>
  );
}
