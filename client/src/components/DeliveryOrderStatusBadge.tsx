import { useTranslation } from 'react-i18next';
import { StatusBadge } from '@/components/shared';
import { isReleased, isSale, type BillingStatus, type NoteType } from './deliveryOrderBilling';

interface Props {
  note: { status: string; noteType?: NoteType; billingStatus?: BillingStatus };
}

/** Billing state of a posted Surat Jalan; the document status of any other. */
export function DeliveryOrderStatusBadge({ note }: Props) {
  const { t } = useTranslation('delivery');
  if (note.status !== 'Submitted') return <StatusBadge status={note.status} docType="delivery_order" />;
  if (isReleased(note)) return <StatusBadge status="Submitted" label={t('billing.released')} tone="warning" />;
  if (!isSale(note)) return <StatusBadge status="Submitted" label={t('billing.notBilled')} tone="neutral" />;
  switch (note.billingStatus) {
    case 'Partial': return <StatusBadge status="Submitted" label={t('billing.partial')} tone="info" />;
    case 'Closed': return <StatusBadge status="Submitted" label={t('billing.closed')} tone="neutral" />;
    case 'Billed': return <StatusBadge status="Invoiced" docType="delivery_order" />;
    default: return <StatusBadge status="Uninvoiced" docType="delivery_order" />;
  }
}
