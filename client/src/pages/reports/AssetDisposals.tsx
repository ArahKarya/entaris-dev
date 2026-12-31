/**
 * Laporan Pelepasan Aset: gain and loss of the disposals journalled in the period, read from the lines of
 * the disposal journals, next to the movement of the gain/loss account it has to agree with.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Scale, TrendingDown, TrendingUp } from 'lucide-react';
import api from '@/lib/api';
import { downloadExcel } from '@/lib/exportExcel';
import { formatDate, formatRupiah } from '@/lib/format';
import { useCompanyPDF } from '@/lib/pdf/useCompanyPDF';
import { ComboboxFilter } from '@/components/shared';
import { DISPOSAL_KINDS } from '@/components/fixed-assets/disposal';
import type { DisposalReport, DisposalReportRow, OtherDisposalEntry, UnjournaledDisposal } from '@/components/fixed-assets/disposalReport';
import {
  ExportMenu,
  ReportDataTable,
  ReportFilters,
  ReportPage,
  ReportSection,
  ReportState,
  ReportSummaryCards,
  TOTAL_ROW_CLASS,
  periodLabel,
  rangeForPreset,
  useReportRange,
  type DataColumn,
} from '@/components/report-kit';

const ENDPOINT = '/fixed-assets/disposals';
const NUM = 'whitespace-nowrap';
const NUM_CELL = 'num whitespace-nowrap px-4 py-2.5 text-right max-sm:px-3';
/** Accounting style, as every report (report-kit): a negative amount in parentheses. */
const money = (n: number) => formatRupiah(n, { symbol: false, negative: 'parens' });
const moneyOrDash = (n: number) => (n > 0 ? money(n) : '—');
const day = (d: string | null) => (d ? formatDate(d) : '—');

function useColumns() {
  const { t } = useTranslation('assetTax', { keyPrefix: 'disposalReport' });
  const { t: tFinance } = useTranslation('finance');
  const figures: DataColumn<UnjournaledDisposal>[] = [
    {
      key: 'asset', header: t('columns.asset'), rowHeader: true, className: 'min-w-48',
      render: (r) => (
        <>
          <span>{r.name}</span>
          <span className="block text-xs font-normal text-muted-foreground"><span className="font-mono">{r.assetNumber}</span> · {r.category}</span>
        </>
      ),
    },
    { key: 'date', header: t('columns.date'), className: NUM, render: (r) => day(r.disposalDate) },
    { key: 'kind', header: t('columns.kind'), render: (r) => (r.kind ? tFinance(`disposeAssetDialog.kinds.${r.kind}`) : '—') },
    { key: 'cost', header: t('columns.cost'), numeric: true, className: NUM, render: (r) => money(r.cost) },
    { key: 'accumulated', header: t('columns.accumulated'), numeric: true, className: NUM, render: (r) => money(r.accumulated) },
    { key: 'bookValue', header: t('columns.bookValue'), numeric: true, className: NUM, render: (r) => money(r.bookValue) },
    { key: 'proceeds', header: t('columns.proceeds'), numeric: true, className: NUM, render: (r) => money(r.proceeds) },
  ];
  const booked: DataColumn<DisposalReportRow>[] = [
    ...figures,
    { key: 'gain', header: t('columns.gain'), numeric: true, className: NUM, render: (r) => moneyOrDash(r.gainLoss) },
    { key: 'loss', header: t('columns.loss'), numeric: true, className: NUM, render: (r) => moneyOrDash(-r.gainLoss) },
    {
      key: 'journal', header: t('columns.journal'), className: NUM,
      render: (r) => (
        <>
          <span className="font-mono text-xs">{r.entryNumber ?? '—'}</span>
          <span className="block text-xs text-muted-foreground">{day(r.journalDate)}</span>
        </>
      ),
    },
    { key: 'buyer', header: t('columns.buyer'), render: (r) => r.buyerName ?? '—' },
    { key: 'proof', header: t('columns.proof'), className: 'max-w-56 break-words', render: (r) => r.disposalProof ?? '—' },
  ];
  const others: DataColumn<OtherDisposalEntry>[] = [
    { key: 'journal', header: t('columns.journal'), rowHeader: true, className: 'whitespace-nowrap font-mono text-xs', render: (r) => r.entryNumber ?? '—' },
    { key: 'date', header: t('columns.journalDate'), className: NUM, render: (r) => day(r.date) },
    { key: 'narration', header: t('columns.narration'), render: (r) => r.narration ?? '—' },
    { key: 'amount', header: t('columns.amount'), numeric: true, className: NUM, render: (r) => money(r.amount) },
  ];
  return { figures, booked, others };
}

function TotalRow({ totals }: { totals: DisposalReport['totals'] }) {
  const { t } = useTranslation('assetTax', { keyPrefix: 'disposalReport' });
  return (
    <tr className={TOTAL_ROW_CLASS}>
      <th scope="row" className="px-4 py-2.5 text-left max-sm:px-3">{t('total')}</th>
      <td colSpan={2} className="px-4 py-2.5 max-sm:px-3">{t('assetCount', { count: totals.count })}</td>
      {[totals.cost, totals.accumulated, totals.bookValue, totals.proceeds, totals.gain, totals.loss].map((n, i) => (
        <td key={i} className={NUM_CELL}>{money(n)}</td>
      ))}
      <td colSpan={3} aria-hidden="true" />
    </tr>
  );
}

function LedgerCheck({ report }: { report: DisposalReport }) {
  const { t } = useTranslation('assetTax', { keyPrefix: 'disposalReport' });
  const { account, reconciliation } = report;
  const lines: Array<[string, number]> = [
    [t('ledger.movement', { account: `${account.accountNumber} ${account.name}` }), reconciliation.movement],
    [t('ledger.disposals'), reconciliation.disposalsNet],
    [t('ledger.difference'), reconciliation.difference],
  ];
  return (
    <ReportSection title={t('ledger.title')} description={t('ledger.description')}>
      <dl className="space-y-1.5 text-sm">
        {lines.map(([label, value]) => (
          <div key={label} className="flex items-baseline justify-between gap-4 last:border-t last:border-border last:pt-1.5 last:font-semibold">
            <dt>{label}</dt>
            <dd className="num whitespace-nowrap">{formatRupiah(value, { negative: 'parens' })}</dd>
          </div>
        ))}
      </dl>
    </ReportSection>
  );
}

export default function AssetDisposals() {
  const { t } = useTranslation('assetTax', { keyPrefix: 'disposalReport' });
  const { t: tFinance } = useTranslation('finance');
  const company = useCompanyPDF();
  const { startDate, endDate, setRange } = useReportRange(rangeForPreset('year'));
  const [category, setCategory] = useState('');
  const [kind, setKind] = useState('');
  const columns = useColumns();

  const params = { startDate, endDate, ...(category && { category }), ...(kind && { kind }) };
  const { data, isLoading, isError, refetch } = useQuery<DisposalReport>({
    queryKey: ['fixed-assets', 'disposals', params],
    queryFn: async () => (await api.get(ENDPOINT, { params })).data,
  });
  const categories = useQuery<string[]>({
    queryKey: ['fixed-assets', 'categories'],
    queryFn: async () => (await api.get('/fixed-assets/categories')).data,
  });

  const fileName = `Pelepasan-Aset-${startDate}-sd-${endDate}`;
  const period = periodLabel({ startDate, endDate });
  const totals = data?.totals;

  return (
    <ReportPage
      title={t('title')}
      description={t('description')}
      period={period}
      actions={
        <ExportMenu
          disabled={isLoading || isError || !data}
          onExcel={() => downloadExcel(`${ENDPOINT}/export`, params, fileName)}
          pdf={{
            fileName: `${fileName}.pdf`,
            render: async () => {
              const { DisposalReportPDF } = await import('@/lib/pdf/DisposalReportPDF');
              return <DisposalReportPDF company={company} period={period} report={data!} />;
            },
          }}
        />
      }
      filters={
        <ReportFilters mode="range" value={{ startDate, endDate }} onChange={setRange}>
          <ComboboxFilter
            label={t('category')}
            allLabel={t('allCategories')}
            searchPlaceholder={t('categorySearch')}
            value={category}
            onChange={setCategory}
            options={(categories.data ?? []).map((c) => ({ value: c, label: c }))}
            loading={categories.isLoading}
            className="w-full sm:w-48"
          />
          <ComboboxFilter
            label={t('kind')}
            allLabel={t('allKinds')}
            value={kind}
            onChange={setKind}
            options={DISPOSAL_KINDS.map((k) => ({ value: k, label: tFinance(`disposeAssetDialog.kinds.${k}`) }))}
            className="w-full sm:w-40"
          />
        </ReportFilters>
      }
      summary={
        <ReportSummaryCards
          loading={isLoading}
          failed={isError}
          items={[
            { label: t('summary.gain'), value: totals?.gain ?? 0, icon: TrendingUp },
            { label: t('summary.loss'), value: totals?.loss ?? 0, icon: TrendingDown, tone: 'neutral' },
            { label: t('summary.net'), value: totals?.net ?? 0, icon: Scale },
          ]}
        />
      }
    >
      <ReportState isLoading={isLoading} isError={isError} onRetry={() => refetch()}>
        {data && (
          <div className="space-y-4">
            <ReportDataTable
              caption={t('caption')}
              columns={columns.booked}
              rows={data.rows}
              getRowKey={(r) => r.assetId}
              emptyText={t('empty')}
              footer={data.rows.length > 0 ? <TotalRow totals={data.totals} /> : undefined}
            />
            <LedgerCheck report={data} />
            {data.reconciliation.otherEntries.length > 0 && (
              <ReportSection flush title={t('others.title')} count={data.reconciliation.otherEntries.length} description={t('others.description')}>
                <ReportDataTable variant="bare" caption={t('others.title')} columns={columns.others} rows={data.reconciliation.otherEntries} getRowKey={(r, i) => r.journalEntryId ?? String(i)} />
              </ReportSection>
            )}
            {data.elsewhere.length > 0 && (
              <ReportSection flush title={t('elsewhere.title')} count={data.elsewhere.length} description={t('elsewhere.description')}>
                <ReportDataTable variant="bare" caption={t('elsewhere.title')} columns={columns.booked} rows={data.elsewhere} getRowKey={(r) => r.assetId} />
              </ReportSection>
            )}
            {data.unjournaled.length > 0 && (
              <ReportSection flush title={t('unjournaled.title')} count={data.unjournaled.length} description={t('unjournaled.description')}>
                <ReportDataTable variant="bare" caption={t('unjournaled.title')} columns={columns.figures} rows={data.unjournaled} getRowKey={(r) => r.assetId} />
              </ReportSection>
            )}
          </div>
        )}
      </ReportState>
    </ReportPage>
  );
}
