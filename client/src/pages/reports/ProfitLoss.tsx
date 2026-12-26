import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BarChart3, Layers, TrendingUp } from 'lucide-react';
import api from '@/lib/api';
import { exportToExcel } from '@/lib/exportExcel';
import { useCompanyPDF } from '@/lib/pdf/useCompanyPDF';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';
import LedgerDetailDrawer from '@/components/reports/LedgerDetailDrawer';
import { plRowLabel, plStatementRows, type PlLabels, type PlLine, type PlRow, type PlRowKind, type PlUnclassified } from '@/lib/profitLossStatement';
import {
  ExportMenu,
  ReportFilters,
  ReportNotice,
  ReportPage,
  ReportState,
  ReportSummaryCards,
  ReportTable,
  periodLabel,
  useReportRange,
  type ReportRow,
  type ReportRowKind,
} from '@/components/report-kit';

interface ProfitLossReport {
  statement: PlLine[];
  summary: { revenue: number; grossProfit: number; netProfit: number };
  meta: { unclassified: PlUnclassified[] };
}

/** Statement rows in the report table: account rows sit one level under their section heading. */
const TABLE_KIND: Record<PlRowKind, ReportRowKind> = {
  section: 'section', group: 'group', item: 'item', groupDirect: 'item', empty: 'note', sectionTotal: 'subtotal', subtotal: 'total', net: 'grand',
};

const ProfitLoss: React.FC = () => {
  const { t } = useTranslation('reports');
  const columns = [{ key: 'balance', label: t('reportsShared.amountRp') }];
  // Default = satu bulan penuh (bukan month-to-date) supaya entri akhir-bulan
  // (penyusutan & jurnal penyesuaian tgl 30/31) langsung muncul.
  const { startDate, endDate, setRange } = useReportRange();
  const company = useCompanyPDF();
  const companySettings = useCompanySettings();

  // Drill-down drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedAccount, setSelectedAccount] = useState<{ id: string; name: string } | null>(null);

  const { data: report, isLoading, isError, refetch } = useQuery({
    queryKey: ['profit-loss', startDate, endDate],
    queryFn: async () => {
      const r = await api.get<ProfitLossReport>('/reports/profit-loss', { params: { startDate, endDate } });
      return r.data;
    },
  });

  const statementRows: PlRow[] = useMemo(() => plStatementRows(report?.statement), [report]);
  const labels: PlLabels = useMemo(() => ({
    line: (key) => t(`profitLoss.lines.${key}`),
    sectionTotal: (section) => t('profitLoss.sectionTotal', { section }),
    empty: t('profitLoss.emptySection'),
    groupDirect: t('profitLoss.groupDirect'),
  }), [t]);
  const unclassified = report?.meta?.unclassified ?? [];

  const handleExport = () => {
    const flat = statementRows.map((row) => ({
      [t('reportsShared.accountNumber')]: row.code ?? '',
      [t('reportsShared.accountName')]: `${'  '.repeat(Math.max(0, row.level - 1))}${plRowLabel(row, labels)}`,
      [t('reportsShared.amountRp')]: row.amount ?? '',
    }));
    return exportToExcel(flat, `Laba-Rugi-${startDate}-sd-${endDate}`);
  };

  const rows: ReportRow[] = useMemo(() => statementRows.map((row): ReportRow => {
    const text = plRowLabel(row, labels);
    const accountId = row.accountId;
    return {
      key: row.key,
      kind: TABLE_KIND[row.kind],
      label: text,
      code: row.code,
      level: row.level > 0 ? row.level - 1 : undefined,
      values: row.amount === null ? undefined : [row.amount],
      onSelect: accountId ? () => { setSelectedAccount({ id: accountId, name: text }); setDrawerOpen(true); } : undefined,
    };
  }), [statementRows, labels]);

  return (
    <>
      <ReportPage
        title={t('profitLoss.title')}
        description={t('profitLoss.description', { company: companySettings?.companyName || t('profitLoss.companyFallback') })}
        period={periodLabel({ startDate, endDate })}
        actions={
          <ExportMenu
            disabled={isLoading || isError}
            onExcel={handleExport}
            pdf={{
              fileName: `Laba-Rugi-${startDate}-sd-${endDate}.pdf`,
              render: async () => {
                const { ProfitLossPDF } = await import('@/lib/pdf/ReportPDF');
                return (
                  <ProfitLossPDF
                    company={company}
                    period={t('reportsShared.dateRange', { start: startDate, end: endDate })}
                    statement={report?.statement ?? []}
                  />
                );
              },
            }}
          />
        }
        filters={
          <>
            <ReportFilters mode="range" value={{ startDate, endDate }} onChange={setRange} />
            {unclassified.length > 0 && (
              <ReportNotice>
                {t('profitLoss.unclassifiedNotice', { accounts: unclassified.map((u) => `${u.accountNumber} ${u.name}`).join(', ') })}
              </ReportNotice>
            )}
          </>
        }
        summary={
          <ReportSummaryCards
            loading={isLoading}
            failed={isError}
            items={[
              { label: t('profitLoss.lines.REVENUE'), value: report?.summary?.revenue || 0, icon: TrendingUp, tone: 'positive' },
              { label: t('profitLoss.lines.GROSS_PROFIT'), value: report?.summary?.grossProfit || 0, icon: Layers, tone: 'neutral' },
              { label: t('profitLoss.lines.NET_PROFIT'), value: report?.summary?.netProfit || 0, icon: BarChart3 },
            ]}
          />
        }
      >
        <ReportState isLoading={isLoading} isError={isError} onRetry={() => refetch()}>
          <ReportTable
            caption={t('profitLoss.caption', { period: periodLabel({ startDate, endDate }) })}
            columns={columns}
            codeHeader={t('reportsShared.accountNumber')}
            rows={rows}
          />
        </ReportState>
      </ReportPage>

      <LedgerDetailDrawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        accountId={selectedAccount?.id || null}
        accountName={selectedAccount?.name || ''}
        startDate={startDate}
        endDate={endDate}
      />
    </>
  );
};

export default ProfitLoss;
