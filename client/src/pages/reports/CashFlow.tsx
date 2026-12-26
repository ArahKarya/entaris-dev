import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowRightLeft, Banknote, Building2, TrendingUp, Wallet } from 'lucide-react';
import api from '@/lib/api';
import { formatRupiah } from '@/lib/format';
import { exportToExcel } from '@/lib/exportExcel';
import { useCompanyPDF } from '@/lib/pdf/useCompanyPDF';
import LedgerDetailDrawer from '@/components/reports/LedgerDetailDrawer';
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
} from '@/components/report-kit';

interface CashFlowItem {
  accountId?: string | null;
  accountNumber?: string;
  name: string;
  amount: number;
  /** The disposals of registered assets, one row for the cash received. */
  kind?: 'assetSale';
}

/** GET /reports/cash-flow: from the ledger of the CASH accounts (E2-R20). */
export interface CashFlowData {
  operating: number;
  investing: number;
  financing: number;
  netChange: number;
  details: {
    operating: CashFlowItem[];
    investing: CashFlowItem[];
    financing: CashFlowItem[];
  };
  /** Cash at the end of the day before the range, plus OPENING journals inside it. */
  openingCash?: number;
  /** The part of openingCash booked by OPENING journals inside the range. */
  openingBalanceEntries?: number;
  closingCash?: number;
  /** openingCash + netChange - closingCash; 0 on a sound ledger. */
  difference?: number;
  meta?: { review?: CashFlowItem[] };
}

const CashFlow: React.FC = () => {
  const { t } = useTranslation('reports');
  const columns = [{ key: 'amount', label: t('reportsShared.amountRp') }];
  const { startDate, endDate, setRange } = useReportRange();
  const company = useCompanyPDF();
  const [ledgerOf, setLedgerOf] = useState<CashFlowItem | null>(null);
  const itemName = (item: CashFlowItem) => (item.kind === 'assetSale' ? t('cashFlow.assetSale') : item.name);

  const { data, isLoading, isError, refetch } = useQuery<CashFlowData>({
    queryKey: ['report-cash-flow', startDate, endDate],
    queryFn: async () => {
      const res = await api.get('/reports/cash-flow', { params: { startDate, endDate } });
      return res.data;
    },
  });

  const sections = [
    { key: 'operating', label: t('cashFlow.operating'), icon: TrendingUp, value: data?.operating || 0, items: data?.details?.operating || [] },
    { key: 'investing', label: t('cashFlow.investing'), icon: Building2, value: data?.investing || 0, items: data?.details?.investing || [] },
    { key: 'financing', label: t('cashFlow.financing'), icon: Banknote, value: data?.financing || 0, items: data?.details?.financing || [] },
  ];

  const netChange = data?.netChange ?? 0;
  const openingCash = data?.openingCash ?? 0;
  const closingCash = data?.closingCash ?? openingCash + netChange;
  const difference = data?.difference ?? 0;
  const openingEntries = data?.openingBalanceEntries ?? 0;
  const review = data?.meta?.review ?? [];

  const handleExport = () => {
    const hCategory = t('cashFlow.excel.category');
    const hDescription = t('reportsShared.description');
    const hAmount = t('reportsShared.amountRp');
    const row = (category: string, description: string, amount: number) => ({ [hCategory]: category, [hDescription]: description, [hAmount]: amount });
    const rows: object[] = [];
    for (const s of sections) {
      for (const item of s.items) {
        rows.push(row(s.label, itemName(item), item.amount));
      }
      rows.push(row(s.label, t('cashFlow.subtotal', { label: s.label }), s.value));
    }
    rows.push(row('---', t('cashFlow.excel.netChange'), netChange));
    rows.push(row('---', t('cashFlow.openingCash'), openingCash));
    if (difference !== 0) rows.push(row('---', t('cashFlow.difference'), difference));
    rows.push(row('---', t('cashFlow.closingCash'), closingCash));
    exportToExcel(rows, `Arus-Kas-${startDate}-sd-${endDate}`);
  };

  const rows: ReportRow[] = sections.flatMap<ReportRow>((s) => [
    { key: `${s.key}-head`, kind: 'section', label: s.label },
    ...(s.items.length > 0
      ? s.items.map<ReportRow>((item, idx) => ({
        key: `${s.key}-${idx}`,
        label: itemName(item),
        code: item.accountNumber,
        values: [item.amount],
        onSelect: item.accountId ? () => setLedgerOf(item) : undefined,
        selectLabel: t('trialBalance.viewLedger', { name: item.name }),
      }))
      : [{ key: `${s.key}-empty`, kind: 'note' as const, label: t('cashFlow.noMovement') }]),
    { key: `${s.key}-subtotal`, kind: 'subtotal', label: t('cashFlow.subtotal', { label: s.label }), values: [s.value] },
  ]);

  const footer: ReportRow[] = [
    { key: 'net', kind: 'total', label: t('cashFlow.netChangeRow'), values: [netChange] },
    { key: 'opening', label: t('cashFlow.openingCash'), values: [openingCash] },
    ...(difference !== 0 ? [{ key: 'difference', label: t('cashFlow.difference'), values: [difference] }] : []),
    { key: 'closing', kind: 'grand', label: t('cashFlow.closingCash'), values: [closingCash] },
  ];

  const period = periodLabel({ startDate, endDate });

  return (
    <>
      <ReportPage
        title={t('cashFlow.title')}
        description={t('cashFlow.description')}
        period={period}
        actions={
          <ExportMenu
            disabled={isLoading || isError}
            onExcel={handleExport}
            pdf={{
              fileName: `Arus-Kas-${startDate}-sd-${endDate}.pdf`,
              render: async () => {
                const { CashFlowPDF } = await import('@/lib/pdf/ReportPDF');
                return (
                  <CashFlowPDF
                    company={company}
                    period={t('reportsShared.dateRange', { start: startDate, end: endDate })}
                    operating={data?.operating ?? 0}
                    investing={data?.investing ?? 0}
                    financing={data?.financing ?? 0}
                    netChange={netChange}
                    operatingItems={(data?.details?.operating ?? []).map((it) => ({ description: itemName(it), amount: it.amount }))}
                    investingItems={(data?.details?.investing ?? []).map((it) => ({ description: itemName(it), amount: it.amount }))}
                    financingItems={(data?.details?.financing ?? []).map((it) => ({ description: itemName(it), amount: it.amount }))}
                    openingBalance={openingCash}
                    closingBalance={closingCash}
                    difference={difference}
                  />
                );
              },
            }}
          />
        }
        filters={
          <>
            <ReportFilters mode="range" value={{ startDate, endDate }} onChange={setRange} />
            {!isLoading && !isError && difference !== 0 && (
              <ReportNotice>{t('cashFlow.differenceNotice', { amount: formatRupiah(difference, { negative: 'parens' }) })}</ReportNotice>
            )}
            {!isLoading && !isError && openingEntries !== 0 && (
              <ReportNotice tone="info">{t('cashFlow.openingEntriesNotice', { amount: formatRupiah(openingEntries, { negative: 'parens' }) })}</ReportNotice>
            )}
            {!isLoading && !isError && review.length > 0 && (
              <ReportNotice tone="info">
                {t('cashFlow.reviewNotice', { accounts: review.map((r) => r.accountNumber || r.name).join(', ') })}
              </ReportNotice>
            )}
          </>
        }
        summary={
          <ReportSummaryCards
            loading={isLoading}
            failed={isError}
            items={[
              { label: t('cashFlow.openingCash'), value: openingCash, icon: Wallet },
              ...sections.map((s) => ({ label: s.label, value: s.value, icon: s.icon })),
              { label: t('cashFlow.netChange'), value: netChange, icon: ArrowRightLeft },
              { label: t('cashFlow.closingCash'), value: closingCash, icon: Wallet },
            ]}
          />
        }
      >
        <ReportState isLoading={isLoading} isError={isError} onRetry={() => refetch()}>
          <ReportTable
            caption={t('cashFlow.caption', { period })}
            columns={columns}
            labelHeader={t('reportsShared.description')}
            codeHeader={t('reportsShared.accountNumber')}
            rows={rows}
            footer={footer}
          />
        </ReportState>
      </ReportPage>

      <LedgerDetailDrawer
        isOpen={ledgerOf !== null}
        onClose={() => setLedgerOf(null)}
        accountId={ledgerOf?.accountId ?? null}
        accountName={ledgerOf?.name ?? ''}
        startDate={startDate}
        endDate={endDate}
      />
    </>
  );
};

export default CashFlow;
