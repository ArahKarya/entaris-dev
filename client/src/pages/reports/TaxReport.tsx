import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowDownCircle, ArrowUpCircle, Receipt, Scale } from 'lucide-react';
import { format } from 'date-fns';
import api from '@/lib/api';
import { formatRupiah, LOCALE } from '@/lib/format';
import { exportToExcel } from '@/lib/exportExcel';
import { TaxMonthDrawer, type TaxMonthRange } from '@/components/reports/TaxMonthDrawer';
import { TaxReportNotices, type PendingDeliveryVat } from '@/components/reports/TaxReportNotices';
import { VatLedgerCheck, type VatLedgerCheckData } from '@/components/reports/VatLedgerCheck';
import {
  ExportMenu,
  ReportFilters,
  ReportMetricGrid,
  ReportPage,
  ReportState,
  ReportSummaryCards,
  ReportTable,
  periodLabel,
  useReportRange,
  type ReportRow,
} from '@/components/report-kit';

interface TaxFigures {
  ppnKeluaran: number;
  ppnMasukan: number;
  ppnDiBiaya: number;
  net: number;
  jurnalManual: { keluaran: number; masukan: number };
  selisihBukuBesar: { keluaran: number; masukan: number };
}

interface TaxMonth extends TaxFigures {
  month: string;
}

/** The server also sends `pph: null`: PPh is not calculated yet, so the page says so and shows no figure. */
interface TaxReportData {
  taxStatus: string | null;
  months: TaxMonth[];
  totals: TaxFigures;
  tanpaPpn: { dibebaskan: number; tidakKena: number };
  belumDiakrual: PendingDeliveryVat[];
  glCheck: VatLedgerCheckData;
}

/** "2026-10" -> "Okt 2026" / "Oct 2026" (follows the UI language). */
const monthLabel = (m: string) => {
  const [year, month] = m.split('-').map(Number);
  return new Intl.DateTimeFormat(LOCALE, { month: 'short', year: 'numeric' }).format(new Date(year, month - 1, 1));
};

/** The part of the month inside the range. */
const monthRange = (m: string, range: { startDate: string; endDate: string }): TaxMonthRange => {
  const [year, month] = m.split('-').map(Number);
  const first = `${m}-01`;
  const last = format(new Date(year, month, 0), 'yyyy-MM-dd');
  return {
    label: monthLabel(m),
    startDate: first > range.startDate ? first : range.startDate,
    endDate: last < range.endDate ? last : range.endDate,
  };
};

const NO_FIGURES: TaxFigures = {
  ppnKeluaran: 0, ppnMasukan: 0, ppnDiBiaya: 0, net: 0, jurnalManual: { keluaran: 0, masukan: 0 }, selisihBukuBesar: { keluaran: 0, masukan: 0 },
};
const figures = (v: TaxFigures) => [v.ppnKeluaran, v.ppnMasukan, v.net, v.ppnDiBiaya];

const TaxReport: React.FC = () => {
  const { t } = useTranslation('reports');
  const { t: tv } = useTranslation('vat');
  const [openMonth, setOpenMonth] = useState<TaxMonthRange | null>(null);
  const columns = [
    { key: 'ppnKeluaran', label: t('taxReport.outputVat') },
    { key: 'ppnMasukan', label: tv('report.inputCredited') },
    { key: 'net', label: t('taxReport.vatDiff') },
    { key: 'ppnDiBiaya', label: tv('report.inCost') },
  ];
  // Default: current year to date.
  const today = new Date();
  const { startDate, endDate, setRange } = useReportRange({
    startDate: format(today, 'yyyy-01-01'),
    endDate: format(today, 'yyyy-MM-dd'),
  });

  const { data: report, isLoading, isError, refetch } = useQuery<TaxReportData>({
    queryKey: ['tax-report', startDate, endDate],
    queryFn: async () => {
      const r = await api.get('/tax/report', { params: { startDate, endDate } });
      return r.data;
    },
  });

  const totals = report?.totals ?? NO_FIGURES;
  const months = report?.months ?? [];

  const handleExport = () => {
    if (!report?.months) return;
    const row = (label: string, v: TaxFigures) => ({
      [t('taxReport.month')]: label,
      [t('taxReport.excel.outputVat')]: v.ppnKeluaran,
      [tv('report.excel.inputCredited')]: v.ppnMasukan,
      [t('taxReport.excel.vatDiff')]: v.net,
      [tv('report.excel.inCost')]: v.ppnDiBiaya,
      [tv('report.excel.manualOutput')]: v.jurnalManual.keluaran,
      [tv('report.excel.manualInput')]: v.jurnalManual.masukan,
      [t('taxReport.excel.pph')]: t('taxReport.pphNotCalculated'),
    });
    exportToExcel(
      [...report.months.map((m) => row(nameOf(m.month), m)), row(t('reportsShared.totalUpper'), totals)],
      `Laporan-Pajak-${startDate}-sd-${endDate}`,
    );
  };

  const provisional = new Set(report?.belumDiakrual.map((p) => p.month));
  const nameOf = (m: string) => (provisional.has(m) ? tv('report.provisionalMonth', { month: monthLabel(m) }) : monthLabel(m));
  const differs = (m: TaxMonth) => m.selisihBukuBesar.keluaran !== 0 || m.selisihBukuBesar.masukan !== 0;

  const rows: ReportRow[] = months.map((m) => ({
    key: m.month,
    label: nameOf(m.month),
    values: figures(m),
    onSelect: () => setOpenMonth(monthRange(m.month, { startDate, endDate })),
    selectLabel: tv('report.openMonth', { month: nameOf(m.month) }),
    tone: differs(m) ? 'warning' : undefined,
  }));

  const period = periodLabel({ startDate, endDate });

  return (
    <ReportPage
      title={t('taxReport.title')}
      description={tv('report.description')}
      period={period}
      actions={<ExportMenu disabled={isLoading || isError} onExcel={handleExport} />}
      filters={<ReportFilters mode="range" value={{ startDate, endDate }} onChange={setRange} />}
      summary={
        <ReportSummaryCards
          loading={isLoading}
          failed={isError}
          items={[
            { label: t('taxReport.outputVat'), value: totals.ppnKeluaran, icon: ArrowUpCircle, tone: 'neutral' },
            { label: tv('report.inputCredited'), value: totals.ppnMasukan, icon: ArrowDownCircle, tone: 'neutral' },
            { label: t('taxReport.pph'), value: 0, formatted: t('taxReport.pphNotCalculated'), hint: t('taxReport.pphHint'), icon: Receipt, tone: 'neutral' },
            { label: t('taxReport.vatPayable'), value: totals.net, icon: Scale, tone: 'neutral' },
          ]}
        />
      }
    >
      {report && !isError && (
        <TaxReportNotices taxStatus={report.taxStatus} pending={report.belumDiakrual} inCost={totals.ppnDiBiaya} monthLabel={monthLabel} />
      )}
      <ReportState isLoading={isLoading} isError={isError} isEmpty={months.length === 0} onRetry={() => refetch()}>
        <div className="space-y-4">
          <ReportTable
            caption={t('taxReport.caption', { period })}
            columns={columns}
            labelHeader={t('taxReport.month')}
            zero="dash"
            rows={rows}
            footer={[{ key: 'total', kind: 'total', label: t('reportsShared.total'), values: figures(totals) }]}
          />
          {report && (
            <>
              <ReportMetricGrid
                label={tv('report.untaxed.title')}
                items={[
                  { label: tv('report.untaxed.exempt'), value: formatRupiah(report.tanpaPpn.dibebaskan), hint: tv('report.untaxed.title') },
                  { label: tv('report.untaxed.notTaxable'), value: formatRupiah(report.tanpaPpn.tidakKena), hint: tv('report.untaxed.title') },
                ]}
              />
              <VatLedgerCheck check={report.glCheck} differentMonths={months.filter(differs).map((m) => monthLabel(m.month))} />
            </>
          )}
        </div>
      </ReportState>
      <TaxMonthDrawer month={openMonth} onClose={() => setOpenMonth(null)} />
    </ReportPage>
  );
};

export default TaxReport;
