import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { TrendingUp, TrendingDown, Wallet, Users, Store, CreditCard, Clock, AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/utils';
import api from '@/lib/api';
import { formatRupiah, formatDate } from '@/lib/format';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { LoadError, LoadingState } from '@/components/shared';
import { isInflowPaymentKind } from './payments/cash-ledger';

interface AgingBucket {
  current: number;
  d30: number;
  d60: number;
  d90: number;
  over90: number;
  /** Manual journals with a party on the side's accounts: no age. */
  adjustments?: number;
  /** GL balance less documents, openings and adjustments: no age. */
  difference?: number;
  /** The GL balance of the side's accounts = buckets + adjustments + difference. */
  total?: number;
}

interface TopParty {
  id: string;
  name: string;
  outstanding: number;
}

interface AgingInvoice {
  id: string;
  invoiceNumber: string;
  customerName?: string;
  supplierName?: string;
  outstanding: number;
  daysOverdue: number;
  dueDate: string;
}

interface RecentPayment {
  id: string;
  paymentNumber: string;
  date: string;
  paymentType: string;
  amount: number;
  partyName: string;
  accountName: string;
}

interface DashboardData {
  summary: {
    totalCustomers: number;
    totalSuppliers: number;
    totalPiutang: number;
    totalHutang: number;
    totalCustomerDeposit: number;
    totalVendorDeposit: number;
  };
  topCustomers: TopParty[];
  topVendors: TopParty[];
  agingPiutang: AgingBucket;
  agingPiutangInvoices: AgingInvoice[];
  agingHutang: AgingBucket;
  agingHutangInvoices: AgingInvoice[];
  recentPayments: RecentPayment[];
}

const AGING_LABEL_KEYS = ['partiesTab.aging.current', 'partiesTab.aging.d30', 'partiesTab.aging.d60', 'partiesTab.aging.d90', 'partiesTab.aging.over90'] as const;
const AGING_COLORS = ['bg-success', 'bg-warning', 'bg-warning/60', 'bg-danger/60', 'bg-danger'];

const PANEL = 'rounded-lg border border-border bg-card text-card-foreground shadow-[var(--shadow-1)]';

function AgingBar({ data, label }: { data: AgingBucket; label: string }) {
  const { t } = useTranslation('dashboard');
  const buckets = [data.current, data.d30, data.d60, data.d90, data.over90];
  const unaged = (data.adjustments ?? 0) + (data.difference ?? 0);
  // The headline is the GL total from the server; the bar splits the positive aged amounts only.
  const total = data.total ?? buckets.reduce((s, v) => s + v, 0) + unaged;
  const positive = buckets.reduce((s, v) => s + Math.max(v, 0), 0);
  const hasBalance = unaged !== 0 || buckets.some((v) => v !== 0);

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</h4>
        <span className="num text-sm font-semibold text-foreground">{formatRupiah(total)}</span>
      </div>
      {hasBalance ? (
        <>
          {positive > 0 && (
            <div className="flex h-3 overflow-hidden rounded-sm bg-muted">
              {buckets.map((val, i) => {
                const pct = (Math.max(val, 0) / positive) * 100;
                if (pct < 0.5) return null;
                return (
                  <div
                    key={i}
                    className={cn(AGING_COLORS[i], 'transition-all')}
                    style={{ width: `${pct}%` }}
                    title={`${t(AGING_LABEL_KEYS[i])}: ${formatRupiah(val)}`}
                  />
                );
              })}
            </div>
          )}
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {buckets.map((val, i) => (
              <li key={i} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className={cn('size-2 rounded-full', AGING_COLORS[i])} aria-hidden />
                <span>{t(AGING_LABEL_KEYS[i])}</span>
                <span className="num font-medium text-foreground">{formatRupiah(val)}</span>
              </li>
            ))}
            {unaged !== 0 && (
              <li className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="size-2 rounded-full bg-muted-foreground" aria-hidden />
                <span>{t('partiesTab.aging.unaged')}</span>
                <span className="num font-medium text-foreground">{formatRupiah(unaged)}</span>
              </li>
            )}
          </ul>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{t('partiesTab.noOpenBalance')}</p>
      )}
    </div>
  );
}

export default function PartiesDashboardTab() {
  const { t } = useTranslation('dashboard');
  const { data, isLoading, isError, error, refetch } = useQuery<DashboardData>({
    queryKey: ['parties-dashboard'],
    queryFn: () => api.get('/parties/dashboard').then(r => r.data),
  });

  if (isLoading) return <LoadingState label={t('partiesTab.loading')} />;

  if (isError || !data) {
    return (
      <LoadError
        error={error}
        onRetry={() => refetch()}
        title={t('partiesTab.errorTitle')}
        description={t('partiesTab.errorDescription')}
      />
    );
  }

  const { summary } = data;

  return (
    <div className="space-y-6">
      {/* KPI Cards */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <KPICard icon={<Users size={16} />} label={t('partiesTab.activeCustomers')} value={summary.totalCustomers.toString()} tone="primary" />
        <KPICard icon={<Store size={16} />} label={t('partiesTab.activeSuppliers')} value={summary.totalSuppliers.toString()} tone="info" />
        <KPICard icon={<TrendingUp size={16} />} label={t('partiesTab.totalReceivables')} amount={summary.totalPiutang} tone="danger" />
        <KPICard icon={<TrendingDown size={16} />} label={t('partiesTab.totalPayables')} amount={summary.totalHutang} tone="warning" />
        <KPICard icon={<Wallet size={16} />} label={t('partiesTab.customerDeposit')} amount={summary.totalCustomerDeposit} tone="success" />
        <KPICard icon={<CreditCard size={16} />} label={t('partiesTab.supplierDeposit')} amount={summary.totalVendorDeposit} tone="neutral" />
      </div>

      {/* Aging Piutang & Hutang */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className={cn(PANEL, 'p-5')}>
          <AgingBar data={data.agingPiutang} label={t('partiesTab.agingAr')} />
        </div>
        <div className={cn(PANEL, 'p-5')}>
          <AgingBar data={data.agingHutang} label={t('partiesTab.agingAp')} />
        </div>
      </div>

      {/* Top Customers & Vendors */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <TopList
          title={t('partiesTab.topAr')}
          icon={<TrendingUp size={14} className="text-danger-text" aria-hidden />}
          items={data.topCustomers}
          barColor="bg-danger/60"
        />
        <TopList
          title={t('partiesTab.topAp')}
          icon={<TrendingDown size={14} className="text-warning-text" aria-hidden />}
          items={data.topVendors}
          barColor="bg-warning/70"
        />
      </div>

      {/* Aging Invoices (Overdue) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <OverdueTable title={t('partiesTab.overdueAr')} invoices={data.agingPiutangInvoices} nameField="customerName" />
        <OverdueTable title={t('partiesTab.overdueAp')} invoices={data.agingHutangInvoices} nameField="supplierName" />
      </div>

      {/* Recent Payments */}
      <section className={cn(PANEL, 'overflow-hidden')} aria-labelledby="parties-recent-payments">
        <div className="flex items-center gap-2 border-b border-border px-5 py-4">
          <Clock size={14} className="text-muted-foreground" aria-hidden />
          <h3 id="parties-recent-payments" className="text-sm font-semibold text-foreground">{t('partiesTab.recentPayments')}</h3>
        </div>
        {data.recentPayments.length === 0 ? (
          <div className="p-6 text-center text-sm text-muted-foreground">{t('partiesTab.noPayments')}</div>
        ) : (
          <Table aria-label={t('partiesTab.recentPayments')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('partiesTab.paymentNo')}</TableHead>
                <TableHead className="max-sm:hidden">{t('widgetsShared.date')}</TableHead>
                <TableHead className="max-sm:hidden">{t('partiesTab.partner')}</TableHead>
                <TableHead className="max-sm:hidden">{t('recentMovements.type')}</TableHead>
                <TableHead className="max-sm:hidden">{t('partiesTab.account')}</TableHead>
                <TableHead className="text-right">{t('widgetsShared.amount')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.recentPayments.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="num text-xs">
                    {p.paymentNumber}
                    {/* Phones: the other columns stacked here, so the amount stays in view. */}
                    <span className="block text-sm font-medium sm:hidden">{p.partyName}</span>
                    <span className="block text-muted-foreground sm:hidden">
                      {formatDate(p.date)} · {isInflowPaymentKind(p.paymentType) ? t('partiesTab.receive') : t('partiesTab.pay')} · {p.accountName}
                    </span>
                  </TableCell>
                  <TableCell className="max-sm:hidden">{formatDate(p.date)}</TableCell>
                  <TableCell className="font-medium max-sm:hidden">{p.partyName}</TableCell>
                  <TableCell className="max-sm:hidden">
                    <Badge variant={isInflowPaymentKind(p.paymentType) ? 'success' : 'info'} className="uppercase">
                      {isInflowPaymentKind(p.paymentType) ? t('partiesTab.receive') : t('partiesTab.pay')}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-sm:hidden">{p.accountName}</TableCell>
                  <TableCell className="num text-right font-medium">{formatRupiah(p.amount)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>
    </div>
  );
}

type Tone = 'primary' | 'info' | 'danger' | 'warning' | 'success' | 'neutral';

const TONE_MAP: Record<Tone, { bg: string; text: string }> = {
  primary: { bg: 'bg-primary-subtle', text: 'text-primary-subtle-foreground' },
  info: { bg: 'bg-info-subtle', text: 'text-info-text' },
  danger: { bg: 'bg-danger-subtle', text: 'text-danger-text' },
  warning: { bg: 'bg-warning-subtle', text: 'text-warning-text' },
  success: { bg: 'bg-success-subtle', text: 'text-success-text' },
  neutral: { bg: 'bg-neutral-subtle', text: 'text-neutral-text' },
};

/** `amount` prints short, with the full amount on its own line: two cards share a phone's width. */
function KPICard({ icon, label, value, amount, tone }: { icon: React.ReactNode; label: string; value?: string; amount?: number; tone: Tone }) {
  const c = TONE_MAP[tone];
  const text = value ?? formatRupiah(amount, { compact: true });
  const full = amount === undefined ? text : formatRupiah(amount);
  return (
    <div className={cn('rounded-lg p-4', c.bg)}>
      <div className={cn('mb-2', c.text)} aria-hidden>{icon}</div>
      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={cn('num mt-0.5 truncate text-lg font-bold', c.text)} title={full}>{text}</p>
      {full !== text && <p className="num text-xs text-muted-foreground [overflow-wrap:anywhere]">{full}</p>}
    </div>
  );
}

function TopList({ title, icon, items, barColor }: { title: string; icon: React.ReactNode; items: TopParty[]; barColor: string }) {
  const { t } = useTranslation('dashboard');
  const maxVal = items.length > 0 ? items[0].outstanding : 1;

  return (
    <div className={cn(PANEL, 'p-5')}>
      <div className="mb-4 flex items-center gap-2">
        {icon}
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('partiesTab.noOpenBalance')}</p>
      ) : (
        <ol className="space-y-2.5">
          {items.map((item, i) => {
            const pct = Math.max(5, (item.outstanding / maxVal) * 100);
            return (
              <li key={item.id}>
                <div className="mb-0.5 flex items-center justify-between">
                  <span className="mr-2 truncate text-xs font-medium text-foreground">
                    <span className="mr-1 text-muted-foreground">{i + 1}.</span>
                    {item.name}
                  </span>
                  <span className="num shrink-0 text-xs font-semibold text-foreground">
                    {formatRupiah(item.outstanding)}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-sm bg-muted">
                  <div className={cn(barColor, 'h-full rounded-sm')} style={{ width: `${pct}%` }} />
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function OverdueTable({ title, invoices, nameField }: { title: string; invoices: AgingInvoice[]; nameField: 'customerName' | 'supplierName' }) {
  const { t } = useTranslation('dashboard');
  return (
    <section className={cn(PANEL, 'overflow-hidden')} aria-label={title}>
      <div className="flex items-center gap-2 border-b border-border px-5 py-4">
        <AlertTriangle size={14} className="text-warning-text" aria-hidden />
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      {invoices.length === 0 ? (
        <div className="p-6 text-center text-sm text-muted-foreground">{t('partiesTab.noOverdue')}</div>
      ) : (
        <Table aria-label={title} className="text-xs">
          <TableHeader>
            <TableRow>
              <TableHead>{t('partiesTab.invoice')}</TableHead>
              <TableHead className="max-sm:hidden">{t('partiesTab.partner')}</TableHead>
              <TableHead className="text-right">{t('partiesTab.outstanding')}</TableHead>
              <TableHead className="text-right">{t('partiesTab.days')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invoices.map((inv) => (
              <TableRow key={inv.id}>
                <TableCell className="num">
                  {inv.invoiceNumber}
                  <span className="block font-medium break-words sm:hidden">{inv[nameField]}</span>
                </TableCell>
                <TableCell className="max-w-[120px] truncate font-medium max-sm:hidden">{inv[nameField]}</TableCell>
                <TableCell className="num text-right font-semibold">{formatRupiah(inv.outstanding)}</TableCell>
                <TableCell className="text-right">
                  <Badge
                    variant={inv.daysOverdue > 60 ? 'danger' : inv.daysOverdue > 30 ? 'warning' : 'success'}
                    className="num font-semibold"
                  >
                    {t('partiesTab.daysShort', { count: inv.daysOverdue })}
                  </Badge>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
