import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate } from '@/lib/format';
import { exportToExcel } from '@/lib/exportExcel';
import { useCompanyPDF } from '@/lib/pdf/useCompanyPDF';
import LedgerDetailDrawer from '@/components/reports/LedgerDetailDrawer';
import { bsGroupRows, hasBsGroups, unclassifiedByReason, type BsGroup, type BsGroupLabels, type BsGroupRowKind, type BsUnclassified } from '@/lib/balanceSheetGroups';
import {
  ExportMenu,
  ReportFilters,
  ReportNotice,
  ReportPage,
  ReportState,
  ReportTable,
  flattenAccountTree,
  periodLabel,
  useReportAsOf,
  type AccountNode,
  type ReportRow,
  type ReportRowKind,
} from '@/components/report-kit';

/** A balance-sheet row as the server sends it (services/reports/balanceSheet.ts). */
interface BsNode extends AccountNode {
  kind?: 'account' | 'retainedEarnings' | 'currentProfit' | 'detail';
  detail?: 'retainedAccount' | 'otherCurrentProfit' | 'unclosedProfit' | 'groupDirect';
  accountId?: string | null;
  rootTypeMismatch?: boolean;
  children?: BsNode[];
}

interface BalanceSheetMeta {
  currentProfitFrom: string;
  fiscalYear: { id: string; name: string; isClosed: boolean } | null;
  equityMappingMissing: string[];
  unclassified?: BsUnclassified[];
}

/** Group rows in the report table: a group heading is a collapsible row over its accounts. */
const GROUP_KIND: Record<BsGroupRowKind, ReportRowKind> = { heading: 'group', group: 'group', item: 'item', empty: 'note', total: 'subtotal' };

const BalanceSheet: React.FC = () => {
  const { t } = useTranslation('reports');
  const columns = [{ key: 'balance', label: t('reportsShared.balanceRp') }];
  const { date, setDate } = useReportAsOf();
  const company = useCompanyPDF();

  // Drill-down drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [selectedAccount, setSelectedAccount] = useState<{ id: string; name: string } | null>(null);

  const { data: report, isLoading, isError, refetch } = useQuery({
    queryKey: ['balance-sheet', date],
    queryFn: async () => {
      const r = await api.get('/reports/balance-sheet', { params: { date } });
      return r.data;
    },
  });

  const meta: BalanceSheetMeta | undefined = report?.meta;

  // Synthetic rows (current-year profit, retained earnings and its parts) are labelled here from
  // `kind`; the server's Indonesian `name` is the fallback.
  const groups: BsGroup[] | undefined = hasBsGroups(report?.groups) ? report.groups : undefined;
  const unclassified = unclassifiedByReason(meta?.unclassified);

  const { assets, liabilities, equity, groupLabels } = useMemo(() => {
    const from: string | undefined = report?.meta?.currentProfitFrom;
    const since = from ? formatDate(from, 'long') : null;
    const label = (n: BsNode): string => {
      if (n.kind === 'currentProfit') return since ? t('balanceSheet.rows.currentProfitSince', { date: since }) : t('balanceSheet.rows.currentProfit');
      if (n.kind === 'retainedEarnings') return t('balanceSheet.rows.retainedEarnings');
      if (n.kind === 'detail' && n.detail) return t(`balanceSheet.rows.${n.detail}`);
      return n.rootTypeMismatch ? t('balanceSheet.rows.rootTypeMismatch', { name: n.name }) : n.name;
    };
    const walk = (nodes: BsNode[] | undefined): BsNode[] =>
      (nodes ?? []).map((n) => ({ ...n, name: label(n), children: walk(n.children) }));
    const labels: BsGroupLabels = {
      group: (key) => t(`balanceSheet.groups.${key}`),
      total: (group) => t('balanceSheet.groupTotal', { group }),
      empty: t('balanceSheet.emptyGroup'),
      node: (n) => label(n),
    };
    return { assets: walk(report?.assets), liabilities: walk(report?.liabilities), equity: walk(report?.equity), groupLabels: labels };
  }, [report, t]);

  const handleExport = () => {
    const flatten = (accounts: AccountNode[] | undefined, section: string): object[] =>
      accounts?.flatMap((a): object[] => [
        {
          [t('balanceSheet.excel.section')]: section,
          [t('reportsShared.accountName')]: a.name,
          [t('reportsShared.accountNumber')]: a.accountNumber,
          [t('reportsShared.balanceRp')]: a.balance,
        },
        ...flatten(a.children || [], section),
      ]) || [];
    // With groups: one row per group line, the group name as the section; subtotals have no account number.
    const grouped = (section: 'ASSET' | 'LIABILITY'): object[] =>
      bsGroupRows(groups, section, groupLabels)
        .filter((r) => r.kind !== 'heading' && r.kind !== 'empty')
        .map((r) => ({
          [t('balanceSheet.excel.section')]: groupLabels.group(r.groupKey),
          [t('reportsShared.accountName')]: `${'  '.repeat(Math.max(0, r.level - 1))}${r.label}`,
          [t('reportsShared.accountNumber')]: r.code ?? '',
          [t('reportsShared.balanceRp')]: r.amount,
        }));
    const data = [
      ...(groups ? grouped('ASSET') : flatten(assets, t('balanceSheet.assets'))),
      ...(groups ? grouped('LIABILITY') : flatten(liabilities, t('balanceSheet.liabilities'))),
      ...flatten(equity, t('balanceSheet.equity')),
    ];
    return exportToExcel(data, `Neraca-${date}`);
  };

  const totalAssets: number = report?.totalAssets || 0;
  const totalLiabilities: number = report?.totalLiabilities || 0;
  const totalEquity: number = report?.totalEquity || 0;
  const isBalanced = !isLoading && Math.abs(totalAssets - (totalLiabilities + totalEquity)) <= 1;

  const { assetRows, passivaRows } = useMemo(() => {
    const open = (node: BsNode) => {
      // Parts of retained earnings and group-direct rows open their account's ledger, not the row id.
      setSelectedAccount({ id: node.accountId ?? node.id, name: node.name });
      setDrawerOpen(true);
    };
    const tree = (key: string, nodes: BsNode[]): ReportRow[] => {
      const rows = flattenAccountTree(nodes, { onSelect: (n) => open(n as BsNode) });
      return rows.length > 0 ? rows : [{ key: `${key}-empty`, kind: 'note', label: t('reportsShared.noData') }];
    };
    // Current / non-current groups when the server sends them; the plain tree otherwise.
    const side = (key: string, section: 'ASSET' | 'LIABILITY', nodes: BsNode[]): ReportRow[] => {
      if (!groups) return tree(key, nodes);
      return bsGroupRows(groups, section, groupLabels).map((r): ReportRow => {
        const accountId = r.accountId;
        return {
          key: r.key,
          kind: GROUP_KIND[r.kind],
          label: r.label,
          code: r.code,
          level: r.level,
          values: r.amount === null ? undefined : [r.amount],
          onSelect: accountId ? () => { setSelectedAccount({ id: accountId, name: r.label }); setDrawerOpen(true); } : undefined,
        };
      });
    };
    return {
      assetRows: [
        ...side('assets', 'ASSET', assets),
        { key: 'assets-total', kind: 'grand', label: t('balanceSheet.totalAssets'), values: [totalAssets] },
      ] as ReportRow[],
      passivaRows: [
        { key: 'liab-head', kind: 'section', label: t('balanceSheet.liabilities') },
        ...side('liab', 'LIABILITY', liabilities),
        { key: 'liab-total', kind: 'total', label: t('balanceSheet.totalLiabilities'), values: [totalLiabilities] },
        { key: 'eq-head', kind: 'section', label: t('balanceSheet.equity') },
        ...tree('eq', equity),
        { key: 'eq-total', kind: 'total', label: t('balanceSheet.totalEquity'), values: [totalEquity] },
        { key: 'passiva-total', kind: 'grand', label: t('balanceSheet.totalPassiva'), values: [totalLiabilities + totalEquity] },
      ] as ReportRow[],
    };
  }, [assets, liabilities, equity, groups, groupLabels, totalAssets, totalLiabilities, totalEquity, t]);

  return (
    <>
      <ReportPage
        title={t('balanceSheet.title')}
        description={t('balanceSheet.description')}
        period={periodLabel(date)}
        actions={
          <ExportMenu
            disabled={isLoading || isError}
            onExcel={handleExport}
            pdf={{
              fileName: `Neraca-${date}.pdf`,
              render: async () => {
                const { BalanceSheetPDF } = await import('@/lib/pdf/ReportPDF');
                return (
                  <BalanceSheetPDF
                    company={company}
                    asOf={date}
                    assets={report?.assets ?? []}
                    liabilities={report?.liabilities ?? []}
                    equity={report?.equity ?? []}
                    totalAssets={report?.totalAssets ?? 0}
                    totalLiabilities={report?.totalLiabilities ?? 0}
                    totalEquity={report?.totalEquity ?? 0}
                    groups={groups}
                  />
                );
              },
            }}
          />
        }
        filters={
          <>
            <ReportFilters mode="asOf" value={date} onChange={setDate} />
            {!isLoading && !isError && !isBalanced && (
              <ReportNotice>{t('balanceSheet.unbalanced')}</ReportNotice>
            )}
            {meta && meta.fiscalYear === null && (
              <ReportNotice>{t('balanceSheet.noFiscalYear', { date: formatDate(meta.currentProfitFrom, 'long') })}</ReportNotice>
            )}
            {meta && meta.equityMappingMissing.length > 0 && (
              <ReportNotice>{t('balanceSheet.equityMappingMissing')}</ReportNotice>
            )}
            {unclassified.noGroup.length > 0 && (
              <ReportNotice>{t('balanceSheet.unclassifiedNotice', { accounts: unclassified.noGroup.join(', ') })}</ReportNotice>
            )}
            {unclassified.rootTypeMismatch.length > 0 && (
              <ReportNotice>{t('balanceSheet.rootTypeMismatchNotice', { accounts: unclassified.rootTypeMismatch.join(', ') })}</ReportNotice>
            )}
          </>
        }
      >
        <ReportState isLoading={isLoading} isError={isError} onRetry={() => refetch()}>
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            <ReportTable
              caption={t('balanceSheet.assetsCaption', { date })}
              labelHeader={t('balanceSheet.assets')}
              codeHeader={t('reportsShared.accountNumber')}
              columns={columns}
              rows={assetRows}
            />
            <ReportTable
              caption={t('balanceSheet.passivaCaption', { date })}
              labelHeader={t('balanceSheet.passivaHeader')}
              codeHeader={t('reportsShared.accountNumber')}
              columns={columns}
              rows={passivaRows}
            />
          </div>
        </ReportState>
      </ReportPage>

      <LedgerDetailDrawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        accountId={selectedAccount?.id || null}
        accountName={selectedAccount?.name || ''}
        endDate={date}
      />
    </>
  );
};

export default BalanceSheet;
