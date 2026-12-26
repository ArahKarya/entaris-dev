import { AlertTriangle, Clock, Wallet } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ScheduleReport } from '@/components/reports/ScheduleReport';

export default function PayableSchedule() {
  const { t } = useTranslation('reports');
  return (
    <ScheduleReport
      endpoint="/reports/payable-schedule"
      title={t('payableSchedule.title')}
      description={t('payableSchedule.description')}
      partyHeader={t('payableSchedule.partyHeader')}
      caption={t('payableSchedule.caption')}
      emptyText={t('payableSchedule.empty')}
      fileName={t('payableSchedule.fileName')}
      summary={(summary) => [
        { label: t('payableSchedule.summary.total'), value: summary?.totalOutstanding ?? 0, icon: Wallet, tone: 'neutral', hint: t('reportsShared.invoiceCount', { count: summary?.totalInvoices ?? 0 }) },
        { label: t('scheduleReport.status.overdue'), value: summary?.overdueAmount ?? 0, icon: AlertTriangle, tone: (summary?.overdueAmount ?? 0) > 0 ? 'negative' : 'neutral' },
        { label: t('payableSchedule.summary.dueSoon'), value: summary?.dueSoonAmount ?? 0, icon: Clock, tone: 'neutral' },
      ]}
    />
  );
}
