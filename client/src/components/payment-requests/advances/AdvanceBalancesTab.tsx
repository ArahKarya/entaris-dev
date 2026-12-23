/**
 * "Saldo Uang Muka" tab of Payment Requests (E8-R11): who holds advance money at the end of a day, from
 * payment requests, the cash book and opening balances, next to the advance account in the general
 * ledger. Someone without finance or view-all rights gets only their own row from the server.
 */
import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import { AlertTriangle, BookOpen, CheckCircle2, FileText, HandCoins, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { can, cap } from '@/lib/permissions';
import { useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { Button } from '@/components/ui/button';
import { DataTable, DateInput, DocumentLink, FilterBar, StatCard, listTableProps } from '@/components/shared';
import { PR_ENDPOINT, formatMoney } from '../payment-request';
import { AdvanceDocumentsDialog } from './AdvanceDocumentsDialog';
import { AdvanceOpeningDialog } from './AdvanceOpeningDialog';
import { balanceKey, type AdvanceAccount, type AdvanceBalances, type EmployeeBalance } from './advance-balances';

const FILTER_KEYS = ['asOf'] as const;
const money = (v: number) => formatMoney(v, { symbol: false });

/** The advance account in the general ledger against the balances listed here. */
function AccountComparison({ accounts, asOf }: { accounts: AdvanceAccount[]; asOf: string }) {
  const { t } = useTranslation(['finance', 'auth']);
  if (accounts.length === 0) return null;
  return (
    <ul aria-label={t('advanceBalances.ledger.label', { date: formatDate(asOf) })} className="space-y-2">
      {accounts.map((a) => (
        <li
          key={a.accountId}
          className={`flex items-start gap-2 rounded-md px-3 py-2 text-sm ${a.difference === 0 ? 'bg-success-subtle text-success-text' : 'bg-warning-subtle text-warning-text'}`}
        >
          {a.difference === 0 ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden /> : <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />}
          <span>
            {t(a.difference === 0 ? 'advanceBalances.ledger.match' : 'advanceBalances.ledger.differs', {
              account: `${a.accountNumber} ${a.name}`, gl: formatMoney(a.gl), register: formatMoney(a.register), difference: formatMoney(a.difference),
            })}
            {a.note && ` ${t(`auth:healthCheck.note.${a.note}`)}.`}
          </span>
        </li>
      ))}
    </ul>
  );
}

export const AdvanceBalancesTab = () => {
  const { t } = useTranslation('finance');
  const list = useListState({ filters: FILTER_KEYS });
  const [density, setDensity] = useTableDensity();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  // The employee list of the dialog comes from the cash book module.
  const canRegister = cap('journal.control') && can('journal');

  const query = useQuery({
    queryKey: ['payment-requests', 'advance-balances', list.params],
    queryFn: async () => (await api.get<AdvanceBalances>(`${PR_ENDPOINT}/advances`, { params: list.params })).data,
    placeholderData: keepPreviousData,
  });
  const balances = query.data;
  const loading = !balances && !query.isError;
  const stat = (v: number | undefined) => ({
    loading, value: v === undefined ? '—' : formatRupiah(v, { compact: true }), valueTitle: v === undefined ? undefined : formatMoney(v),
  });

  const columns = useMemo<ColumnDef<EmployeeBalance>[]>(
    () => [
      {
        id: 'name',
        header: t('advanceBalances.columns.employee'),
        cell: ({ row: { original: r } }) => (
          <div className="flex flex-col items-start gap-0.5">
            <DocumentLink onClick={() => setOpenKey(balanceKey(r))}>
              {r.employeeId ? r.name ?? r.employeeId : t('advanceBalances.noEmployee')}
            </DocumentLink>
            {!r.employeeId && <span className="text-xs text-warning-text">{t('advanceBalances.noEmployeeHint')}</span>}
            {r.isActive === false && <span className="text-xs text-muted-foreground">{t('advanceEmployee.inactive')}</span>}
          </div>
        ),
      },
      {
        id: 'requestBalance',
        header: t('advanceBalances.columns.requests'),
        meta: { align: 'right', hideBelow: 'md' },
        cell: ({ row }) => money(row.original.requestBalance),
      },
      {
        id: 'cashBookBalance',
        header: t('advanceBalances.columns.cashBook'),
        meta: { align: 'right', hideBelow: 'md' },
        cell: ({ row }) => money(row.original.cashBookBalance),
      },
      {
        id: 'balance',
        header: t('advanceBalances.columns.balance'),
        meta: { align: 'right' },
        cell: ({ row }) => <span className="font-medium text-foreground">{money(row.original.balance)}</span>,
      },
      {
        id: 'oldest',
        header: t('advanceBalances.columns.oldest'),
        meta: { align: 'right', hideBelow: 'sm', cellClassName: 'whitespace-nowrap' },
        cell: ({ row }) => t('paymentRequests.days', { count: row.original.oldestDays }),
      },
    ],
    [t],
  );

  return (
    <div className="space-y-5">
      <section aria-label={t('advanceBalances.summary')} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard
          label={t('advanceBalances.total')}
          icon={HandCoins}
          {...stat(balances?.totals.balance)}
          hint={balances && t('advanceBalances.asOf', { date: formatDate(balances.asOf) })}
        />
        <StatCard label={t('advanceBalances.fromRequests')} icon={FileText} {...stat(balances?.totals.requestBalance)} hint={t('advanceBalances.fromRequestsHint')} />
        <StatCard label={t('advanceBalances.fromCashBook')} icon={BookOpen} {...stat(balances?.totals.cashBookBalance)} hint={t('advanceBalances.fromCashBookHint')} />
      </section>
      {balances?.accounts && <AccountComparison accounts={balances.accounts} asOf={balances.asOf} />}

      <div className="space-y-3">
        <FilterBar
          list={list}
          searchLabel={t('advanceBalances.searchLabel')}
          searchPlaceholder={t('advanceBalances.searchPlaceholder')}
          actions={
            canRegister && (
              <Button variant="outline" onClick={() => setRegistering(true)}>
                <Plus aria-hidden />
                {t('advanceBalances.opening.open')}
              </Button>
            )
          }
        >
          <div className="flex items-center gap-2">
            <label htmlFor="advance-as-of" className="text-sm text-muted-foreground">{t('advanceBalances.asOfLabel')}</label>
            <DateInput id="advance-as-of" value={list.filters.asOf} onChange={(v) => list.setFilter('asOf', v)} className="w-36" />
          </div>
        </FilterBar>
        <DataTable
          {...listTableProps(list, balances?.total)}
          // The day alone does not narrow the list, so only a search counts as a filter.
          filtered={!!list.search}
          label={t('advanceBalances.table')}
          itemLabel={t('advanceBalances.itemLabel')}
          columns={columns}
          data={balances?.data}
          getRowId={balanceKey}
          loading={query.isLoading}
          fetching={query.isFetching && query.isPlaceholderData}
          error={query.error}
          onRetry={() => query.refetch()}
          onRowClick={(row) => setOpenKey(balanceKey(row))}
          density={density}
          onDensityChange={setDensity}
          empty={{ title: t('advanceBalances.empty.title'), description: t('advanceBalances.empty.description') }}
        />
      </div>

      <AdvanceDocumentsDialog
        employee={balances?.data.find((r) => balanceKey(r) === openKey) ?? null}
        asOf={balances?.asOf ?? ''}
        onClose={() => setOpenKey(null)}
      />
      <AdvanceOpeningDialog open={registering} onClose={() => setRegistering(false)} />
    </div>
  );
};

export default AdvanceBalancesTab;
