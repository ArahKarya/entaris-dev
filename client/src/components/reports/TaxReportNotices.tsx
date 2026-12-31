import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { formatRupiah } from '@/lib/format';
import { ReportNotice } from '@/components/report-kit';

/** `belumDiakrual` of GET /tax/report: PPN of deliveries that the month end has not booked yet. */
export interface PendingDeliveryVat {
  month: string;
  notes: number;
  vat: number;
  unknown: number;
}

interface TaxReportNoticesProps {
  taxStatus: string | null;
  pending: readonly PendingDeliveryVat[];
  inCost: number;
  monthLabel: (month: string) => string;
}

/** What the reader has to know before using the figures. */
export function TaxReportNotices({ taxStatus, pending, inCost, monthLabel }: TaxReportNoticesProps) {
  const { t } = useTranslation('vat');
  return (
    <>
      {!taxStatus && (
        <ReportNotice>
          <p>{t('report.noStatus')} <Link to="/settings?tab=company" className="font-medium underline underline-offset-2">{t('report.openSettings')}</Link></p>
        </ReportNotice>
      )}
      {pending.map((p) => (
        <ReportNotice key={p.month} tone="info">
          <p className="font-medium">{t('report.provisional.title', { month: monthLabel(p.month) })}</p>
          {p.notes > 0 && <p>{t('report.provisional.pending', { count: p.notes, amount: formatRupiah(p.vat) })}</p>}
          {p.unknown > 0 && <p>{t('report.provisional.unknown', { count: p.unknown })}</p>}
        </ReportNotice>
      ))}
      {inCost !== 0 && <ReportNotice tone="info"><p>{t('report.inCostNote')}</p></ReportNotice>}
    </>
  );
}
