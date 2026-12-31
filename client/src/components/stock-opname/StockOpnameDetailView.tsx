/** Read-only detail of one stock opname session, with PDF and cancel. */
import { useQuery } from '@tanstack/react-query';
import { XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import api from '@/lib/api';
import { formatDate, formatNumber, formatRupiah, formatUnitCost, toNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { LoadError, LoadingState, PageHeader, StatCard, StatusBadge } from '@/components/shared';
import PDFDownloadButton from '@/components/PDFDownloadButton';
import { useCompanySettings } from '@/contexts/CompanySettingsContext';

type Num = string | number;

interface OpnameDetailLine {
  id: string;
  systemStock: Num;
  actualStock: Num;
  difference: Num;
  unitCost: Num;
  totalValue: Num;
  /** Absent on a count from before the split. */
  normalQty?: Num | null;
  aboveQty?: Num | null;
  normalValue?: Num | null;
  aboveValue?: Num | null;
  reason?: string | null;
  item: { id: string; code: string; name: string; unit: string };
}

/** Server value summary of the count (E3-R14, GET /stock-opname/:id). */
export interface OpnameSummary {
  surplusValue: number;
  deficitValue: number;
  revaluationValue: number;
  netValue: number;
  /** Net the count's journal put on the inventory accounts; null when not Submitted. */
  journalNet: number | null;
  /** netValue − journalNet; null when not Submitted. */
  difference: number | null;
}

export interface OpnameDetail {
  id: string;
  opnameNumber: string;
  date: string;
  status: string;
  notes: string | null;
  createdBy?: { fullName: string } | null;
  warehouse?: { id: string; code: string; name: string } | null;
  /** The Customer whose consigned goods were counted. */
  ownerParty?: { id: string; name: string } | null;
  items: OpnameDetailLine[];
  summary?: OpnameSummary;
}

/** "Gudang X · Dibuat oleh Y", skipping parts that are missing. */
function headerDescription(detail: OpnameDetail, t: TFunction<'inventory'>, owner: string | null): string | undefined {
  const parts = [
    detail.warehouse ? t('stockOpnameDetailView.header.warehouse', { name: detail.warehouse.name }) : null,
    owner,
    detail.createdBy?.fullName ? t('stockOpnameDetailView.header.createdBy', { name: detail.createdBy.fullName }) : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

const qty = (v: Num) => formatNumber(v, { maxDecimals: 3 });
const num = (v: Num) => toNumber(v) ?? 0;
/** Card value: the short amount with the full one under it. */
const amount = (v: number | undefined) => (v === undefined ? { value: '—' } : { value: formatRupiah(v, { compact: true }), valueTitle: formatRupiah(v) });

/** Which part of a difference went to which account, and why. */
function LineSplit({ line }: { line: OpnameDetailLine }) {
  const { t } = useTranslation('stockCount');
  const part = (quantity: Num, value: Num | null | undefined) => ({ qty: qty(Math.abs(num(quantity))), unit: line.item.unit, value: formatRupiah(Math.abs(num(value ?? 0))) });
  return (
    <div className="text-xs text-muted-foreground">
      {line.normalQty != null && num(line.normalQty) !== 0 && <p>{t('detail.normal', part(line.normalQty, line.normalValue))}</p>}
      {line.aboveQty != null && num(line.aboveQty) !== 0 && (
        <p className="text-warning-text">{t(num(line.difference) < 0 ? 'detail.aboveShortage' : 'detail.aboveSurplus', part(line.aboveQty, line.aboveValue))}</p>
      )}
      {line.reason && <p className="break-words text-foreground">{t('limit.reasonGiven', { reason: line.reason })}</p>}
    </div>
  );
}

interface Props {
  id: string;
  /** Breadcrumb node leading back to the list (keeps the list filters). */
  breadcrumb: React.ReactNode;
  canCancel: boolean;
  onCancel: (opname: { id: string; opnameNumber: string }) => void;
}

export function StockOpnameDetailView({ id, breadcrumb, canCancel, onCancel }: Props) {
  const { t } = useTranslation('inventory');
  const { t: tk } = useTranslation('consignment');
  const companySettings = useCompanySettings();
  const detailQuery = useQuery({
    queryKey: ['stock-opname-detail', id],
    queryFn: async () => (await api.get<OpnameDetail>(`/stock-opname/${id}`)).data,
  });
  const detail = detailQuery.data;

  if (detailQuery.isLoading) {
    return (
      <div className="space-y-5 pb-8">
        <div className="sm:hidden">{breadcrumb}</div>
        <PageHeader title={t('stockOpnameDetailView.loading')} breadcrumb={breadcrumb} />
        <LoadingState label={t('stockOpnameDetailView.loading')} />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-5 pb-8">
        <div className="sm:hidden">{breadcrumb}</div>
        <PageHeader title={t('stockOpnameDetailView.loadError.heading')} breadcrumb={breadcrumb} />
        <LoadError
          error={detailQuery.error}
          onRetry={() => detailQuery.refetch()}
          notFound={{ title: t('stockOpnameDetailView.notFound') }}
        />
      </div>
    );
  }

  const itemsWithDiff = detail.items.filter((i) => num(i.difference) !== 0);
  const summary = detail.summary;
  const revaluation = summary?.revaluationValue ?? 0;
  const glDifference = summary?.difference ?? 0;

  return (
    <div className="space-y-5 pb-8">
      {/* PageHeader hides breadcrumbs below sm; keep a way back on phones. */}
      <div className="sm:hidden">{breadcrumb}</div>
      <PageHeader
        breadcrumb={breadcrumb}
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span className="num">{detail.opnameNumber}</span>
            <StatusBadge status={detail.status} docType="stock_opname" />
          </span>
        }
        description={headerDescription(detail, t, detail.ownerParty ? tk('count.of', { name: detail.ownerParty.name }) : null)}
        actions={
          <>
            <PDFDownloadButton
              className="min-h-11 sm:min-h-9"
              build={async () => {
                const { default: StockOpnamePDF } = await import('@/lib/pdf/StockOpnamePDF');
                return (
                  <StockOpnamePDF
                    opnameNumber={detail.opnameNumber}
                    date={detail.date}
                    status={detail.status}
                    notes={detail.notes}
                    createdBy={detail.createdBy?.fullName}
                    revaluation={revaluation}
                    items={itemsWithDiff.map((i) => ({
                      code: i.item.code,
                      name: i.item.name,
                      unit: i.item.unit,
                      systemStock: num(i.systemStock),
                      actualStock: num(i.actualStock),
                      difference: num(i.difference),
                      unitCost: num(i.unitCost),
                      totalValue: num(i.totalValue),
                    }))}
                    company={{
                      name: companySettings?.companyName || t('stockOpnameDetailView.companyFallback'),
                      address: companySettings?.address,
                      logoUrl: companySettings?.logoUrl,
                    }}
                  />
                );
              }}
              fileName={`stok-opname-${detail.opnameNumber}.pdf`}
              label={t('stockOpnameDetailView.downloadPdf')}
            />
            {detail.status === 'Submitted' && canCancel && (
              <Button
                variant="danger"
                onClick={() => onCancel({ id: detail.id, opnameNumber: detail.opnameNumber })}
              >
                <XCircle aria-hidden />
                {t('stockOpnameDetailView.cancel')}
              </Button>
            )}
          </>
        }
      />

      <section aria-label={t('stockOpnameDetailView.summary.label')} className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatCard label={t('stockOpnameDetailView.summary.date')} value={formatDate(detail.date)} />
        <StatCard label={t('stockOpnameDetailView.summary.itemsCounted')} value={formatNumber(detail.items.length)} />
        <StatCard label={t('stockOpnameDetailView.summary.surplus')} {...amount(summary?.surplusValue)} />
        <StatCard label={t('stockOpnameDetailView.summary.deficit')} {...amount(summary?.deficitValue)} />
        <StatCard
          className="col-span-2 lg:col-span-1"
          label={t('stockOpnameDetailView.summary.net')}
          {...amount(summary?.netValue)}
          hint={
            revaluation !== 0
              ? t('stockOpnameDetailView.summary.netHintRevaluation', { value: formatRupiah(revaluation) })
              : t('stockOpnameDetailView.summary.netHint')
          }
        />
      </section>

      {glDifference !== 0 && (
        <p role="alert" className="rounded-lg border border-warning-border bg-warning-subtle p-3 text-sm text-warning-text">
          {t('stockOpnameDetailView.summary.glDifference', {
            journal: formatRupiah(summary?.journalNet ?? 0),
            difference: formatRupiah(glDifference),
            number: detail.opnameNumber,
          })}
        </p>
      )}

      {detail.notes && (
        <p className="rounded-lg border border-border bg-card p-3 text-sm text-foreground">
          <span className="text-muted-foreground">{t('stockOpnameDetailView.notes')}</span> {detail.notes}
        </p>
      )}

      <section aria-labelledby="opname-diff-heading" className="space-y-3">
        <h2 id="opname-diff-heading" className="text-base font-semibold text-foreground">
          {t('stockOpnameDetailView.diffHeading', { total: formatNumber(itemsWithDiff.length) })}
        </h2>
        {itemsWithDiff.length === 0 ? (
          <p className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
            {t('stockOpnameDetailView.noDiff')}
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <table className="w-full text-sm" aria-labelledby="opname-diff-heading">
              <thead className="border-b border-border bg-muted/50 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2">{t('stockOpnameDetailView.table.item')}</th>
                  <th scope="col" className="hidden px-3 py-2 text-right md:table-cell">{t('stockOpnameDetailView.table.systemStock')}</th>
                  <th scope="col" className="hidden px-3 py-2 text-right md:table-cell">{t('stockOpnameDetailView.table.actualStock')}</th>
                  <th scope="col" className="px-3 py-2 text-right">{t('stockOpnameDetailView.table.difference')}</th>
                  <th scope="col" className="hidden px-3 py-2 text-right lg:table-cell">
                    {t('stockOpnameDetailView.table.unitPrice')} <span className="normal-case">(Rp)</span>
                  </th>
                  <th scope="col" className="px-3 py-2 text-right">
                    {t('stockOpnameDetailView.table.varianceValue')} <span className="normal-case">(Rp)</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {itemsWithDiff.map((i) => {
                  const diff = num(i.difference);
                  return (
                    <tr key={i.id} className={diff > 0 ? 'bg-success-subtle/40' : 'bg-danger-subtle/40'}>
                      <td className="px-3 py-2">
                        <p className="font-medium text-foreground">{i.item.name}</p>
                        <p className="text-xs text-muted-foreground">
                          <span className="num font-mono">{i.item.code}</span> · {i.item.unit}
                        </p>
                        <p className="num text-xs text-muted-foreground md:hidden">
                          {qty(i.systemStock)} → {qty(i.actualStock)}
                        </p>
                        <LineSplit line={i} />
                      </td>
                      <td className="num hidden px-3 py-2 text-right md:table-cell">{qty(i.systemStock)}</td>
                      <td className="num hidden px-3 py-2 text-right md:table-cell">{qty(i.actualStock)}</td>
                      <td
                        className={cn(
                          'num px-3 py-2 text-right font-semibold',
                          diff > 0 ? 'text-success-text' : 'text-danger-text',
                        )}
                      >
                        {diff > 0 ? '+' : ''}
                        {qty(diff)}
                      </td>
                      <td className="num hidden px-3 py-2 text-right lg:table-cell">
                        {formatUnitCost(i.unitCost, { symbol: false })}
                      </td>
                      <td className="num px-3 py-2 text-right whitespace-nowrap">
                        {formatRupiah(i.totalValue, { symbol: false })}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
