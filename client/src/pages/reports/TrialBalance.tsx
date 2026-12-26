import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Search } from 'lucide-react';
import api from '@/lib/api';
import { exportToExcel } from '@/lib/exportExcel';
import { formatRupiah } from '@/lib/format';
import { useCompanyPDF } from '@/lib/pdf/useCompanyPDF';
import { Input } from '@/components/ui/input';
import LedgerDetailDrawer from '@/components/reports/LedgerDetailDrawer';
import {
  ExportMenu,
  ReportFilters,
  ReportNotice,
  ReportPage,
  ReportState,
  ReportTable,
  periodLabel,
  useReportRange,
  type ReportRow,
} from '@/components/report-kit';

interface TrialBalanceItem {
  id: string;
  accountNumber: string;
  name: string;
  accountType?: string;
  isGroup?: boolean;
  isActive?: boolean;
  openingDebit: number;
  openingCredit: number;
  debit: number;
  credit: number;
  closingDebit: number;
  closingCredit: number;
}

type Column = 'openingDebit' | 'openingCredit' | 'debit' | 'credit' | 'closingDebit' | 'closingCredit';
type TrialBalanceTotals = Record<Column, number>;

/** GET /reports/trial-balance: totals and `balanced` cover every account (server side, E2-R17). */
interface TrialBalanceReport {
  rows: TrialBalanceItem[];
  totals: TrialBalanceTotals;
  balanced: boolean;
}

const COLUMNS: readonly Column[] = ['openingDebit', 'openingCredit', 'debit', 'credit', 'closingDebit', 'closingCredit'];

/** The first column pair that disagrees (closing, then movement, then opening), as a positive amount. */
function imbalanceOf(totals: TrialBalanceTotals): number {
  const pairs: Array<[Column, Column]> = [['closingDebit', 'closingCredit'], ['debit', 'credit'], ['openingDebit', 'openingCredit']];
  const diffs = pairs.map(([dr, cr]) => Math.abs(totals[dr] - totals[cr]));
  return diffs.find((d) => d > 0.005) ?? 0;
}

const TrialBalance: React.FC = () => {
  const { t } = useTranslation('reports');
  const columns = COLUMNS.map((key) => ({ key, label: t(`trialBalance.columns.${key}`) }));
  // Default = satu bulan penuh (bukan month-to-date) supaya entri akhir-bulan
  // seperti penyusutan & jurnal penyesuaian (diposting tgl 30/31) langsung muncul.
  const { startDate, endDate, setRange, list } = useReportRange();
  const searchTerm = list.search;
  const company = useCompanyPDF();

  // Drill-down drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedAccount, setSelectedAccount] = useState<{ id: string; name: string } | null>(null);
  const openLedger = (id: string, name: string) => {
    setSelectedAccount({ id, name });
    setDrawerOpen(true);
  };

  const { data: report, isLoading, isError, refetch } = useQuery({
    queryKey: ['trial-balance', startDate, endDate],
    queryFn: async () => {
      const r = await api.get<TrialBalanceReport>('/reports/trial-balance', { params: { startDate, endDate } });
      return r.data;
    },
  });

  const allRows = useMemo(() => report?.rows ?? [], [report]);
  // Search narrows the table only; totals and the balance check stay those of the whole report (G-69).
  const filtered: TrialBalanceItem[] = useMemo(
    () =>
      allRows.filter(
        (item) =>
          (item.name?.toLowerCase() || '').includes(searchTerm.toLowerCase()) ||
          (item.accountNumber || '').includes(searchTerm),
      ),
    [allRows, searchTerm],
  );

  const imbalance = report && !report.balanced ? imbalanceOf(report.totals) : 0;
  const rows: ReportRow[] = useMemo(
    () =>
      filtered.map((item) => ({
        key: item.id,
        label: [item.name, item.isGroup ? `(${t('trialBalance.groupTag')})` : '', item.isActive === false ? `(${t('trialBalance.inactiveTag')})` : '']
          .filter(Boolean)
          .join(' '),
        code: item.accountNumber,
        values: COLUMNS.map((c) => item[c]),
        onSelect: () => openLedger(item.id, item.name),
        selectLabel: t('trialBalance.viewLedger', { name: item.name }),
      })),
    [filtered, t],
  );

  const handleExport = () =>
    exportToExcel(
      allRows.map((item) => ({
        [t('reportsShared.accountNumber')]: item.accountNumber,
        [t('reportsShared.accountName')]: item.name,
        [t('trialBalance.excel.type')]: item.accountType,
        [t('trialBalance.excel.status')]: [item.isGroup ? t('trialBalance.excel.group') : '', item.isActive === false ? t('trialBalance.excel.inactive') : '']
          .filter(Boolean)
          .join(', '),
        ...Object.fromEntries(COLUMNS.map((c) => [t(`trialBalance.columns.${c}`), item[c]])),
      })),
      `Neraca-Saldo-${startDate}-sd-${endDate}`,
    );

  return (
    <>
      <ReportPage
        title={t('trialBalance.title')}
        description={t('trialBalance.description')}
        period={periodLabel({ startDate, endDate })}
        actions={
          <ExportMenu
            disabled={isLoading || isError || !report}
            onExcel={handleExport}
            pdf={{
              fileName: `Neraca-Saldo-${startDate}-sd-${endDate}.pdf`,
              render: async () => {
                const { TrialBalancePDF } = await import('@/lib/pdf/ReportPDF');
                return (
                  <TrialBalancePDF
                    company={company}
                    period={t('reportsShared.dateRange', { start: startDate, end: endDate })}
                    rows={allRows.map((item) => ({ ...item, accountName: item.name }))}
                    totals={report!.totals}
                    balanced={report!.balanced}
                  />
                );
              },
            }}
          />
        }
        filters={
          <>
            <ReportFilters mode="range" value={{ startDate, endDate }} onChange={setRange}>
              <div className="relative w-full sm:w-72">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <Input
                  type="search"
                  aria-label={t('trialBalance.search')}
                  placeholder={t('trialBalance.searchPlaceholder')}
                  value={list.searchInput}
                  onChange={(e) => list.setSearch(e.target.value)}
                  className="pl-9 max-sm:h-11"
                />
              </div>
            </ReportFilters>
            {report && !report.balanced && (
              <ReportNotice>
                {t('trialBalance.unbalanced')} <strong>{formatRupiah(imbalance)}</strong>
              </ReportNotice>
            )}
          </>
        }
      >
        <ReportState
          isLoading={isLoading}
          isError={isError}
          isEmpty={filtered.length === 0}
          filtered={searchTerm !== ''}
          onRetry={() => refetch()}
        >
          <ReportTable
            caption={t('trialBalance.caption', { period: periodLabel({ startDate, endDate }) })}
            columns={columns}
            labelHeader={t('reportsShared.accountName')}
            codeHeader={t('reportsShared.accountNumber')}
            zero="dash"
            dense
            rows={rows}
            footer={
              report
                ? [{
                    key: 'total',
                    kind: 'grand',
                    label: searchTerm !== '' ? t('trialBalance.totalAllRow') : t('trialBalance.totalRow'),
                    values: COLUMNS.map((c) => report.totals[c]),
                  }]
                : undefined
            }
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

export default TrialBalance;
