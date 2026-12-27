import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CalendarClock, CheckCircle2, Wallet } from 'lucide-react';
import api from '@/lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { exportToExcel } from '@/lib/exportExcel';
import { agingPdfProps } from '@/lib/pdf/agingPdfProps';
import { useCompanyPDF } from '@/lib/pdf/useCompanyPDF';
import {
  ExportMenu,
  ReportFilters,
  ReportNotice,
  ReportPage,
  ReportState,
  ReportSummaryCards,
  ReportTable,
  periodLabel,
  useReportAsOf,
  type ReportRow,
} from '@/components/report-kit';

interface AgingProps {
  type: 'Customer' | 'Supplier';
}

interface AgingBuckets {
  current: number;
  d1to30: number;
  d31to60: number;
  d61to90: number;
  over90: number;
}

/** One party of GET /reports/aging (server services/reports/agingViews.ts agingReportView). */
interface AgingParty extends AgingBuckets {
  partyId: string | null;
  name: string;
  /** Opening part of the buckets. */
  opening: number;
  adjustments: number;
  difference: number;
  /** Buckets + adjustments + difference = the party's GL balance. */
  total: number;
}

interface AgingBody {
  asOf: string;
  parties: AgingParty[];
  buckets: AgingBuckets;
  documents: number;
  opening: number;
  adjustments: number;
  difference: number;
  glTotal: number;
  total: number;
}

const isAgingBody = (v: unknown): v is AgingBody => !!v && Array.isArray((v as AgingBody).parties);

const bucketValues = (b: AgingBuckets) => [b.current, b.d1to30, b.d31to60, b.d61to90, b.over90];

const AgingAnalysis: React.FC<AgingProps> = ({ type }) => {
  const { t } = useTranslation('reports');
  const { date, setDate } = useReportAsOf();
  // Judul = label registry rute (Umur Piutang / Umur Hutang); nama file ekspor tetap.
  const isCustomer = type === 'Customer';
  const title = isCustomer ? t('agingAnalysis.titleAr') : t('agingAnalysis.titleAp');
  const exportName = isCustomer ? 'Aging Piutang' : 'Aging Hutang';
  const subtitle = isCustomer ? t('agingAnalysis.descriptionAr') : t('agingAnalysis.descriptionAp');
  const company = useCompanyPDF();

  const { data: agingData, isLoading, isError, refetch } = useQuery({
    queryKey: ['aging-report', type, date],
    queryFn: async () => {
      const response = await api.get('/reports/aging', { params: { type, asOf: date } });
      return response.data;
    },
  });

  const body = isAgingBody(agingData) ? agingData : null;
  const parties = body?.parties ?? [];
  const zeroBuckets: AgingBuckets = { current: 0, d1to30: 0, d31to60: 0, d61to90: 0, over90: 0 };
  const buckets = body?.buckets ?? zeroBuckets;
  const adjustments = body?.adjustments ?? 0;
  const difference = body?.difference ?? 0;
  const glTotal = body?.glTotal ?? 0;
  const agedTotal = (body?.documents ?? 0) + (body?.opening ?? 0);
  // What has no age (manual adjustments + the difference against the GL) gets its own column only when a
  // party has some, so every row still adds up to its total.
  const withUnaged = parties.some((p) => p.adjustments !== 0 || p.difference !== 0);
  // Party differences of opposite sign can net to 0: the review flag follows the parties, not the net.
  const partiesWithDifference = parties.filter((p) => p.difference !== 0).length;
  const needsReview = partiesWithDifference > 0;
  const unagedValue = (v: number) => (withUnaged ? [v] : []);

  const columns = [
    { key: 'current', label: t('agingAnalysis.columns.current') },
    { key: 'd1', label: t('agingAnalysis.columns.d1') },
    { key: 'd31', label: t('agingAnalysis.columns.d31') },
    { key: 'd61', label: t('agingAnalysis.columns.d61') },
    { key: 'd91', label: t('agingAnalysis.columns.d91') },
    ...(withUnaged ? [{ key: 'unaged', label: t('agingAnalysis.columns.unaged') }] : []),
    { key: 'total', label: t('agingAnalysis.columns.total') },
  ];
  const lastOnly = (v: number) => [...Array(columns.length - 1).fill(null), v];

  const handleExport = () => {
    const h = {
      name: t('agingAnalysis.excel.name'),
      current: t('agingAnalysis.excel.current'),
      d1: t('agingAnalysis.excel.d1'),
      d31: t('agingAnalysis.excel.d31'),
      d61: t('agingAnalysis.excel.d61'),
      d91: t('agingAnalysis.excel.d91'),
      opening: t('agingAnalysis.excel.opening'),
      adjustments: t('agingAnalysis.excel.adjustments'),
      difference: t('agingAnalysis.excel.difference'),
      total: t('agingAnalysis.excel.total'),
    };
    const toRow = (name: string, v: AgingBuckets & Pick<AgingParty, 'opening' | 'adjustments' | 'difference' | 'total'>) => ({
      [h.name]: name,
      [h.current]: v.current,
      [h.d1]: v.d1to30,
      [h.d31]: v.d31to60,
      [h.d61]: v.d61to90,
      [h.d91]: v.over90,
      [h.opening]: v.opening,
      [h.adjustments]: v.adjustments,
      [h.difference]: v.difference,
      [h.total]: v.total,
    });
    const grand = { ...buckets, opening: body?.opening ?? 0, adjustments, difference, total: glTotal };
    const excelRows = [...parties.map((p) => toRow(p.name, p)), toRow(t('reportsShared.totalUpper'), grand)];
    exportToExcel(excelRows, `${exportName}-${date}`);
  };

  const tableRows: ReportRow[] =
    parties.length === 0
      ? [{ key: 'empty', kind: 'note', label: t('agingAnalysis.empty') }]
      : parties.map((p, idx) => ({
          key: p.partyId ?? `no-party-${idx}`,
          label: p.name,
          values: [...bucketValues(p), ...unagedValue(p.adjustments + p.difference), p.total],
          tone: p.difference !== 0 ? 'warning' : undefined,
        }));

  // Aged total + manual adjustments + difference = the GL of the side's accounts.
  const footer: ReportRow[] = [
    { key: 'aged', kind: 'subtotal', label: t('agingAnalysis.rows.agedTotal'), values: [...bucketValues(buckets), ...unagedValue(0), agedTotal] },
    { key: 'opening', label: t('agingAnalysis.rows.opening'), level: 1, values: lastOnly(body?.opening ?? 0) },
    { key: 'adjustments', label: t('agingAnalysis.rows.adjustments'), values: lastOnly(adjustments) },
    { key: 'difference', label: t('agingAnalysis.rows.difference'), values: lastOnly(difference), tone: needsReview ? 'warning' : undefined },
    { key: 'gl', kind: 'grand', label: t('agingAnalysis.rows.glTotal'), values: [...bucketValues(buckets), ...unagedValue(adjustments + difference), glTotal] },
  ];

  const pdf = agingPdfProps(agingData);

  return (
    <ReportPage
      title={title}
      description={subtitle}
      period={periodLabel(date)}
      actions={
        <ExportMenu
          disabled={isLoading || isError}
          onExcel={handleExport}
          pdf={{
            fileName: `${exportName}-${date}.pdf`,
            render: async () => {
              const { AgingPDF } = await import('@/lib/pdf/ReportPDF');
              return <AgingPDF company={company} type={type} rows={pdf.rows} totals={pdf.totals} asOf={pdf.asOf ?? date} summary={pdf.summary} />;
            },
          }}
        />
      }
      filters={
        <>
          <ReportFilters mode="asOf" value={date} onChange={setDate} />
          {needsReview && (
            <ReportNotice tone="warning">
              {difference !== 0
                ? t('agingAnalysis.differenceNotice', { date: formatDate(body?.asOf ?? date), amount: formatRupiah(difference, { negative: 'parens' }) })
                : t('agingAnalysis.offsetDifferenceNotice', { date: formatDate(body?.asOf ?? date), count: partiesWithDifference })}
            </ReportNotice>
          )}
          {buckets.over90 > 0 && <ReportNotice tone="warning">{t('agingAnalysis.criticalNotice')}</ReportNotice>}
        </>
      }
      summary={
        <ReportSummaryCards
          loading={isLoading}
          failed={isError}
          items={[
            { label: t('agingAnalysis.summary.total'), value: glTotal, icon: Wallet, tone: 'neutral' },
            { label: t('agingAnalysis.summary.current'), value: buckets.current, icon: CheckCircle2, tone: 'positive' },
            { label: t('agingAnalysis.summary.overdue'), value: buckets.d31to60 + buckets.d61to90, icon: CalendarClock, tone: 'neutral' },
            { label: t('agingAnalysis.summary.critical'), value: buckets.over90, icon: AlertTriangle, tone: buckets.over90 > 0 ? 'negative' : 'neutral' },
          ]}
        />
      }
    >
      <ReportState isLoading={isLoading} isError={isError} onRetry={() => refetch()}>
        <ReportTable
          caption={isCustomer ? t('agingAnalysis.captionAr', { title }) : t('agingAnalysis.captionAp', { title })}
          columns={columns}
          labelHeader={t('agingAnalysis.excel.name')}
          zero="dash"
          rows={tableRows}
          footer={footer}
        />
      </ReportState>
    </ReportPage>
  );
};

export default AgingAnalysis;
