/**
 * Laporan Persediaan vs Buku Besar: per inventory account the ledger, the stock value and what explains the gap at
 * the end of a day, with the Surat Jalan nobody has billed yet. The list is information, not a difference.
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { FileClock, Scale, Truck } from 'lucide-react';
import api from '@/lib/api';
import { formatDate, formatNumber, formatRupiah } from '@/lib/format';
import {
  ReportDataTable,
  ReportFilters,
  ReportPage,
  ReportSection,
  ReportState,
  ReportSummaryCards,
  TOTAL_ROW_CLASS,
  useReportAsOf,
  type DataColumn,
} from '@/components/report-kit';

interface AccountRow {
  accountId: string | null;
  accountNumber: string;
  name: string;
  gl: number;
  bookValue: number;
  notJournaled: number;
  leftOut: number;
  other: number;
}

interface InventoryVsLedgerReport {
  asOf: string;
  accounts: AccountRow[];
  total: AccountRow;
}

interface UnbilledLine {
  deliveryOrderItemId: string;
  itemName: string;
  unit: string;
  open: number;
  priceSource: 'SALES_ORDER' | 'NOTE' | null;
}

interface UnbilledRow {
  id: string;
  doNumber: string;
  deliveryDay: string;
  customerName: string;
  ageDays: number;
  lines: UnbilledLine[];
  net: number;
  cost: number;
  problem: 'DO_PRICE_MISSING' | 'DO_VAT_MISSING' | null;
  accrual: 'ACCRUED' | 'WAITING' | 'OFF' | 'BEFORE_START' | 'PROBLEM';
  accruedMonth: string | null;
}

interface UnbilledReport {
  asOf: string;
  rows: UnbilledRow[];
  totals: { count: number; net: number; cost: number };
}

const NUM = 'whitespace-nowrap';
const NUM_CELL = 'num whitespace-nowrap px-4 py-2.5 text-right max-sm:px-3';
const LABEL_CELL = 'px-4 py-2.5 text-left max-sm:px-3';
const money = (n: number) => formatRupiah(n, { symbol: false });

function useAccountColumns(): DataColumn<AccountRow>[] {
  const { t } = useTranslation('delivery', { keyPrefix: 'inventoryVsLedger' });
  return [
    {
      key: 'account', header: t('columns.account'), rowHeader: true, className: 'min-w-48',
      render: (r) => <><span className="font-mono text-xs">{r.accountNumber}</span> {r.name}</>,
    },
    { key: 'gl', header: t('columns.gl'), numeric: true, className: NUM, render: (r) => money(r.gl) },
    { key: 'bookValue', header: t('columns.bookValue'), numeric: true, className: NUM, render: (r) => money(r.bookValue) },
    {
      key: 'notJournaled', header: t('columns.notJournaled'), numeric: true, className: NUM,
      render: (r) => (
        <>
          {money(r.notJournaled)}
          {r.leftOut !== 0 && <span className="block text-xs text-muted-foreground">{t('leftOut', { amount: money(r.leftOut) })}</span>}
        </>
      ),
    },
    {
      key: 'other', header: t('columns.other'), numeric: true, className: (r) => (r.other === 0 ? NUM : `${NUM} font-semibold text-danger-text`),
      render: (r) => money(r.other),
    },
  ];
}

function useUnbilledColumns(): DataColumn<UnbilledRow>[] {
  const { t } = useTranslation('delivery', { keyPrefix: 'inventoryVsLedger.unbilled' });
  const accrual = (r: UnbilledRow) => (r.accrual === 'ACCRUED' ? t('accrual.ACCRUED', { month: r.accruedMonth }) : t(`accrual.${r.accrual}`));
  return [
    { key: 'note', header: t('columns.note'), rowHeader: true, className: 'whitespace-nowrap font-mono text-xs', render: (r) => r.doNumber },
    { key: 'date', header: t('columns.date'), className: NUM, render: (r) => formatDate(r.deliveryDay) },
    { key: 'customer', header: t('columns.customer'), render: (r) => r.customerName },
    {
      key: 'rest', header: t('columns.rest'), className: 'min-w-56',
      render: (r) => (
        <ul className="space-y-1">
          {r.lines.map((l) => (
            <li key={l.deliveryOrderItemId}>
              <span className="num">{formatNumber(l.open, { maxDecimals: 3 })} {l.unit}</span> {l.itemName}
              <span className="block text-xs text-muted-foreground">{t(`priceSource.${l.priceSource ?? 'NONE'}`)}</span>
            </li>
          ))}
        </ul>
      ),
    },
    { key: 'net', header: t('columns.net'), numeric: true, className: NUM, render: (r) => money(r.net) },
    { key: 'cost', header: t('columns.cost'), numeric: true, className: NUM, render: (r) => money(r.cost) },
    { key: 'age', header: t('columns.age'), numeric: true, className: NUM, render: (r) => t('days', { count: r.ageDays }) },
    {
      key: 'accrual', header: t('columns.accrual'), className: 'min-w-40',
      render: (r) => (
        <>
          {accrual(r)}
          {r.problem && <span className="block text-xs text-warning-text">{t(`problem.${r.problem}`)}</span>}
        </>
      ),
    },
  ];
}

function UnbilledList({ asOf }: { asOf: string }) {
  const { t } = useTranslation('delivery', { keyPrefix: 'inventoryVsLedger.unbilled' });
  const columns = useUnbilledColumns();
  const { data, isLoading, isError, refetch } = useQuery<UnbilledReport>({
    queryKey: ['reports', 'unbilled-deliveries', asOf],
    queryFn: async () => (await api.get('/reports/unbilled-deliveries', { params: { asOf } })).data,
  });
  return (
    <ReportState isLoading={isLoading} isError={isError} onRetry={() => refetch()}>
      {data && (
        <ReportSection flush icon={Truck} title={t('title')} count={data.totals.count} description={t('description')}>
          <ReportDataTable
            variant="bare"
            caption={t('title')}
            columns={columns}
            rows={data.rows}
            getRowKey={(r) => r.id}
            emptyText={t('empty')}
            footer={data.rows.length > 0 ? (
              <tr className={TOTAL_ROW_CLASS}>
                <th scope="row" colSpan={4} className={LABEL_CELL}>{t('total')}</th>
                <td className={NUM_CELL}>{money(data.totals.net)}</td>
                <td className={NUM_CELL}>{money(data.totals.cost)}</td>
                <td colSpan={2} aria-hidden="true" />
              </tr>
            ) : undefined}
          />
        </ReportSection>
      )}
    </ReportState>
  );
}

export default function InventoryVsLedger() {
  const { t } = useTranslation('delivery', { keyPrefix: 'inventoryVsLedger' });
  const { date, setDate } = useReportAsOf();
  const columns = useAccountColumns();
  const { data, isLoading, isError, refetch } = useQuery<InventoryVsLedgerReport>({
    queryKey: ['reports', 'inventory-vs-ledger', date],
    queryFn: async () => (await api.get('/reports/inventory-vs-ledger', { params: { asOf: date } })).data,
  });
  const total = data?.total;

  return (
    <ReportPage
      title={t('title')}
      description={t('description')}
      period={t('asOf', { date: formatDate(date) })}
      filters={<ReportFilters mode="asOf" value={date} onChange={setDate} />}
      summary={
        <ReportSummaryCards
          loading={isLoading}
          failed={isError}
          items={[
            { label: t('summary.gap'), value: total ? total.gl - total.bookValue : 0, icon: Scale },
            { label: t('columns.notJournaled'), value: total?.notJournaled ?? 0, icon: FileClock, tone: 'neutral' },
            { label: t('columns.other'), value: total?.other ?? 0, icon: Scale, tone: 'neutral' },
          ]}
        />
      }
    >
      <div className="space-y-4">
        <ReportState isLoading={isLoading} isError={isError} onRetry={() => refetch()}>
          {data && (
            <ReportDataTable
              caption={t('caption')}
              columns={columns}
              rows={data.accounts}
              getRowKey={(r) => r.accountId ?? r.accountNumber}
              emptyText={t('empty')}
              footer={data.accounts.length > 0 ? (
                <tr className={TOTAL_ROW_CLASS}>
                  <th scope="row" className={LABEL_CELL}>{t('total')}</th>
                  {[data.total.gl, data.total.bookValue, data.total.notJournaled, data.total.other].map((n, i) => (
                    <td key={i} className={NUM_CELL}>{money(n)}</td>
                  ))}
                </tr>
              ) : undefined}
            />
          )}
        </ReportState>
        <UnbilledList asOf={date} />
      </div>
    </ReportPage>
  );
}
