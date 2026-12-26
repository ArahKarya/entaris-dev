import { AlertTriangle, CheckCircle2, Wallet } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ScheduleReport } from '@/components/reports/ScheduleReport';

export default function ReceivableSchedule() {
  const { t } = useTranslation('reports');
  return (
    <ScheduleReport
      endpoint="/reports/receivable-schedule"
      title={t('receivableSchedule.title')}
      description={t('receivableSchedule.description')}
      partyHeader={t('receivableSchedule.partyHeader')}
      caption={t('receivableSchedule.caption')}
      emptyText={t('receivableSchedule.empty')}
      fileName={t('receivableSchedule.fileName')}
      summary={(summary) => [
        { label: t('receivableSchedule.summary.total'), value: summary?.totalOutstanding ?? 0, icon: Wallet, tone: 'neutral', hint: t('reportsShared.invoiceCount', { count: summary?.totalInvoices ?? 0 }) },
        { label: t('scheduleReport.status.overdue'), value: summary?.overdueAmount ?? 0, icon: AlertTriangle, tone: (summary?.overdueAmount ?? 0) > 0 ? 'negative' : 'neutral' },
        {
          label: t('scheduleReport.status.on_track'),
          value: (summary?.totalOutstanding ?? 0) - (summary?.overdueAmount ?? 0),
          icon: CheckCircle2,
          tone: 'positive',
        },
      ]}
    />
  );
}
