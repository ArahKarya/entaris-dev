/** The return of consigned goods whose processing fee an Invoice bills; shown only for a Customer who has such returns. */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ComboField } from '@/components/fixed-assets/ComboField';
import api from '@/lib/api';
import { formatDate } from '@/lib/format';

interface NoteRow {
  id: string;
  doNumber: string;
  date: string;
  noteType: string;
  consignmentFeeInvoices?: { invoiceNumber: string }[];
}

interface Props {
  customerId: string;
  value: string;
  onChange: (noteId: string) => void;
  className?: string;
}

/** The newest returns; older ones have had their Invoice. */
const LIMIT = 200;

export function ConsignmentReturnField({ customerId, value, onChange, className }: Props) {
  const { t } = useTranslation('consignment');
  const { data: returns = [] } = useQuery<NoteRow[]>({
    queryKey: ['delivery-orders', 'consignment-returns', customerId],
    queryFn: async () => {
      const { data } = await api.get(`/delivery-orders?partyId=${customerId}&status=NotBillable&limit=${LIMIT}`);
      return (data.data as NoteRow[]).filter((n) => n.noteType === 'CONSIGNMENT_RETURN');
    },
    enabled: !!customerId,
  });
  const options = useMemo(() => returns.map((n) => {
    const billed = (n.consignmentFeeInvoices ?? []).map((i) => i.invoiceNumber).join(', ');
    return { value: n.id, label: [n.doNumber, formatDate(n.date), ...(billed ? [t('fee.billed', { numbers: billed })] : [])].join(' · ') };
  }), [returns, t]);
  if (options.length === 0) return null;
  return (
    <ComboField label={t('fee.label')} hint={t('fee.hint')} value={value} onChange={onChange} options={options}
      placeholder={t('fee.none')} searchPlaceholder={t('fee.search')} className={className} />
  );
}
