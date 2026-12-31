/**
 * Retur Pembelian detail (GET /purchase/returns/:id): source, the payable / accrual / credit split,
 * the lines with their value at average, and journal JV-<RB>. Cancelling (doc.cancel) brings the
 * goods back and releases the Supplier credit; the server refuses it once that credit is used.
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { XCircle } from 'lucide-react';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { formatDate, formatNumber, formatRupiah, toNumber } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { LoadError, LoadingState, StatusBadge } from '@/components/shared';
import { DetailSheet } from '@/components/purchase-cash/DetailSheet';
import { Callout } from '@/components/purchase-cash/ErrorAlert';

type Money = string | number;

export interface PurchaseReturnDetail {
  id: string;
  returnNumber: string;
  date: string;
  status: string;
  apReducedAmount: Money;
  accrualReducedAmount: Money;
  creditCreatedAmount: Money;
  vatCredited?: Money;
  inventoryCredit: Money;
  varianceAmount: Money;
  reason?: string | null;
  cancelReason?: string | null;
  cancelledAt?: string | null;
  supplier?: { id: string; name: string } | null;
  purchaseInvoice?: { id: string; invoiceNumber: string } | null;
  goodsReceipt?: { id: string; sttNumber: string } | null;
  vendorDeposit?: { id: string; paymentNumber: string; amount: Money; status: string } | null;
  items: Array<{
    id: string; itemName: string; unit: string; quantity: Money; apUnitValue: Money; apAmount: Money; outValue: Money;
    warehouse?: { name: string } | null;
  }>;
  journal?: {
    entryNumber: string;
    status: string;
    items: Array<{ id: string; debit: Money; credit: Money; account?: { accountNumber: string; name: string } | null }>;
  } | null;
}

interface Props {
  returnId: string | null;
  onClose: () => void;
  /** Shown for a Submitted return when the viewer may cancel it. */
  onCancel?: (ret: PurchaseReturnDetail) => void;
}

const num = (v: Money | null | undefined) => toNumber(v ?? 0) ?? 0;
const th = 'px-3 py-2 text-xs font-semibold uppercase text-muted-foreground';
const sectionTitle = 'mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground';

export function PurchaseReturnDetailDrawer({ returnId, onClose, onCancel }: Props) {
  const { t } = useTranslation('purchasing');
  const { t: tv } = useTranslation('vat');
  const { data: ret, isLoading, error, refetch } = useQuery({
    queryKey: ['purchase-returns', 'detail', returnId],
    queryFn: async () => (await api.get<PurchaseReturnDetail>(`/purchase/returns/${returnId}`)).data,
    enabled: !!returnId,
  });

  const amounts = ret
    ? ([
        ['apReduced', ret.apReducedAmount],
        ['accrualReduced', ret.accrualReducedAmount],
        ['credit', ret.creditCreatedAmount],
        ['inventoryCredit', ret.inventoryCredit],
        ['variance', ret.varianceAmount],
      ] as const).filter(([key, v]) => key === 'inventoryCredit' || num(v) !== 0)
    : [];

  return (
    <DetailSheet
      open={!!returnId}
      onClose={onClose}
      size="lg"
      title={isLoading ? t('shared.loading') : ret?.returnNumber ?? t('purchaseReturnDetail.fallbackTitle')}
      description={t('purchaseReturnDetail.description')}
      badge={ret && <StatusBadge status={ret.status} docType="purchase_return" />}
      footer={ret && onCancel && ret.status === 'Submitted' && (
        <Button variant="outline" className="h-11 border-danger/40 text-danger-text sm:h-9" onClick={() => onCancel(ret)}>
          <XCircle aria-hidden /> {t('purchaseReturnDetail.cancel')}
        </Button>
      )}
    >
      {isLoading || !returnId ? (
        <LoadingState label={t('purchaseReturnDetail.loading')} />
      ) : !ret ? (
        <LoadError error={error} onRetry={() => void refetch()} notFound={{ title: t('purchaseReturnDetail.notFound') }} />
      ) : (
        <div className="space-y-5">
          <dl className="grid grid-cols-2 gap-3 border-b border-border pb-5 text-xs sm:grid-cols-4">
            <div><dt className="text-muted-foreground">{t('purchaseReturnDetail.supplier')}</dt><dd className="font-medium text-foreground">{ret.supplier?.name ?? '—'}</dd></div>
            <div><dt className="text-muted-foreground">{t('purchaseReturnDetail.date')}</dt><dd className="font-medium text-foreground">{formatDate(ret.date)}</dd></div>
            <div>
              <dt className="text-muted-foreground">{t('purchaseReturnDetail.source')}</dt>
              <dd className="font-mono font-medium text-foreground">{ret.purchaseInvoice?.invoiceNumber ?? ret.goodsReceipt?.sttNumber ?? '—'}</dd>
            </div>
            {ret.vendorDeposit && (
              <div><dt className="text-muted-foreground">{t('purchaseReturnDetail.creditDoc')}</dt><dd className="font-mono font-medium text-foreground">{ret.vendorDeposit.paymentNumber}</dd></div>
            )}
          </dl>

          <section aria-label={t('purchaseReturnDetail.amountsTitle')}>
            <h3 className={sectionTitle}>{t('purchaseReturnDetail.amountsTitle')}</h3>
            <dl className="space-y-1 rounded-lg bg-muted/40 p-3 text-sm">
              {amounts.map(([key, v]) => (
                <div key={key} className="flex justify-between">
                  <dt>{t(`purchaseReturnDetail.amounts.${key}`)}</dt>
                  <dd className="tabular-nums">{formatRupiah(num(v))}</dd>
                </div>
              ))}
              {num(ret.vatCredited) !== 0 && (
                <div className="flex justify-between">
                  <dt>{tv('purchase.returnCredited')}</dt>
                  <dd className="tabular-nums">{formatRupiah(num(ret.vatCredited))}</dd>
                </div>
              )}
            </dl>
          </section>

          <section>
            <h3 className={sectionTitle}>{t('purchaseReturnDetail.itemsTitle', { count: ret.items.length })}</h3>
            <div
              role="region"
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              tabIndex={0}
              aria-label={t('purchaseReturnDetail.itemsTable')}
              className="overflow-x-auto rounded-xl border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <table className="w-full sm:min-w-[36rem] text-sm">
                <thead className="border-b border-border bg-muted">
                  <tr>
                    <th scope="col" className={cn(th, 'text-left')}>{t('purchaseReturnDetail.columns.item')}</th>
                    <th scope="col" className={cn(th, 'text-right')}>{t('purchaseReturnDetail.columns.qty')}</th>
                    <th scope="col" className={cn(th, 'text-right')}>{t('purchaseReturnDetail.columns.apAmount')}</th>
                    <th scope="col" className={cn(th, 'text-right max-sm:hidden')}>{t('purchaseReturnDetail.columns.outValue')}</th>
                  </tr>
                </thead>
                <tbody>
                  {ret.items.map((it) => (
                    <tr key={it.id} className="border-b border-border last:border-0">
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-foreground">{it.itemName}</p>
                        <p className="text-xs text-muted-foreground">{it.warehouse?.name ?? '—'} · {formatRupiah(num(it.apUnitValue))}/{it.unit}</p>
                        <p className="num text-xs text-muted-foreground sm:hidden">{t('purchaseReturnDetail.columns.outValue')} {formatRupiah(num(it.outValue))}</p>
                      </td>
                      <td className="num px-3 py-2.5 text-right text-xs">{formatNumber(num(it.quantity), { maxDecimals: 3 })} {it.unit}</td>
                      <td className="num px-3 py-2.5 text-right text-xs">{formatRupiah(num(it.apAmount))}</td>
                      <td className="num px-3 py-2.5 text-right text-xs max-sm:hidden">{formatRupiah(num(it.outValue))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {ret.journal && (
            <section>
              <h3 className={sectionTitle}>
                {t('purchaseReturnDetail.journalTitle', { number: ret.journal.entryNumber })}
                {ret.journal.status === 'Cancelled' && <span className="ml-2 normal-case text-danger-text">{t('purchaseReturnDetail.journalVoid')}</span>}
              </h3>
              <table className="w-full text-xs" aria-label={t('purchaseReturnDetail.journalTable')}>
                <thead>
                  <tr>
                    <th scope="col" className={cn(th, 'text-left')}>{t('purchaseReturnDetail.columns.account')}</th>
                    <th scope="col" className={cn(th, 'text-right')}>{t('purchaseReturnDetail.columns.debit')}</th>
                    <th scope="col" className={cn(th, 'text-right')}>{t('purchaseReturnDetail.columns.credit')}</th>
                  </tr>
                </thead>
                <tbody>
                  {ret.journal.items.map((ji) => (
                    <tr key={ji.id} className="border-t border-border">
                      <td className="px-3 py-1.5">{ji.account ? `${ji.account.accountNumber} · ${ji.account.name}` : '—'}</td>
                      <td className="num px-3 py-1.5 text-right">{num(ji.debit) ? formatRupiah(num(ji.debit)) : ''}</td>
                      <td className="num px-3 py-1.5 text-right">{num(ji.credit) ? formatRupiah(num(ji.credit)) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {ret.reason && (
            <section>
              <h3 className={sectionTitle}>{t('purchaseReturnDetail.reason')}</h3>
              <p className="whitespace-pre-wrap text-sm text-foreground">{ret.reason}</p>
            </section>
          )}

          {ret.status === 'Cancelled' && (
            <Callout tone="danger">
              {t('purchaseReturnDetail.cancelledNotice', { reason: ret.cancelReason || '—' })}
            </Callout>
          )}
        </div>
      )}
    </DetailSheet>
  );
}
