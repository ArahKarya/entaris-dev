/**
 * Sales returns that wait for a decision. They have no number and no effect yet, so they stand above the
 * posted returns; the server shows a user without approval.view_all only their own.
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Clock } from 'lucide-react';
import api from '@/lib/api';
import { can } from '@/lib/permissions';
import { formatDate, formatNumber, formatRupiah } from '@/lib/format';
import { StatusBadge, type Paginated } from '@/components/shared';

const SHOWN = 20;

interface WaitingReturn {
  id: string;
  requestStatus: string;
  requestedAt: string;
  requestedBy: string;
  viaAira: boolean;
  date: string | null;
  reason: string | null;
  totalReturn: number;
  customer: { id: string; name: string } | null;
  salesInvoice: { id: string; invoiceNumber: string } | null;
  deliveryOrder?: { id: string; doNumber: string } | null;
  items: { itemName: string; quantity: number; unit: string }[];
}

export function WaitingSalesReturns() {
  const { t } = useTranslation('sales');
  const { data } = useQuery({
    queryKey: ['sales-returns', 'waiting'],
    queryFn: async () => (await api.get<Paginated<WaitingReturn>>('/sales-returns', { params: { status: 'PendingApproval', limit: SHOWN } })).data,
  });
  const rows = data?.data ?? [];
  if (rows.length === 0) return null;
  const total = data?.total ?? rows.length;
  const canOpen = can('approvals');

  return (
    <section aria-label={t('waitingReturns.title', { count: total })} className="rounded-lg border border-warning/30 bg-warning-subtle/40 p-3 sm:p-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <Clock className="size-4 text-warning-text" aria-hidden /> {t('waitingReturns.title', { count: total })}
      </h2>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('waitingReturns.description')}</p>
      <ul className="mt-3 divide-y divide-border rounded-lg border border-border bg-card">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-col gap-2 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="break-words font-medium text-foreground">
                {r.customer?.name ?? '—'} <span className="font-mono text-xs font-normal text-muted-foreground">{r.salesInvoice?.invoiceNumber ?? r.deliveryOrder?.doNumber}</span>
              </p>
              <p className="break-words text-xs text-muted-foreground">
                {r.items.map((it) => `${it.itemName} ${formatNumber(it.quantity, { maxDecimals: 3 })} ${it.unit}`).join(', ')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(r.viaAira ? 'waitingReturns.requestedAira' : 'waitingReturns.requested', { name: r.requestedBy, date: formatDate(r.requestedAt) })}
                {r.date && ` · ${t('waitingReturns.returnDate', { date: formatDate(r.date) })}`}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-3">
              <StatusBadge status={r.requestStatus} docType="approval" />
              <span className="font-medium tabular-nums">{formatRupiah(r.totalReturn)}</span>
              {canOpen && (
                <Link to={`/approvals?request=${encodeURIComponent(r.id)}`} className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline sm:min-h-8">
                  {t('waitingReturns.open')}
                </Link>
              )}
            </div>
          </li>
        ))}
      </ul>
      {total > rows.length && <p className="mt-2 text-xs text-muted-foreground">{t('waitingReturns.more', { count: total - rows.length })}</p>}
    </section>
  );
}
