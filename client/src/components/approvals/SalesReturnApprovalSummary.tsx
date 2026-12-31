/**
 * Queued Retur Penjualan: the payload names only line ids and quantities, so the server resolves the
 * goods and Customer and computes the figures from the plan the posting uses (context `salesReturn`,
 * services/salesReturnApprovalView.ts).
 */
import { useTranslation } from 'react-i18next';
import { formatNumber, formatRupiah } from '@/lib/format';
import { SalesReturnPreviewPanel } from '../sales-return/SalesReturnPreviewPanel';
import type { SalesReturnFigures } from '../sales-return/useSalesReturnPreview';

interface SalesReturnView {
  /** Number of the source: the Invoice, or with `deliveryReturn` the Surat Jalan that is not billed yet. */
  invoiceNumber: string;
  deliveryReturn?: true;
  customerName: string;
  reason: string | null;
  /** `deliveredFrom`: the warehouse the goods left, when they would go back into another one. */
  lines: { itemName: string; quantity: number; unit: string; restock: boolean; warehouse: string | null; deliveredFrom: string | null; total: string | null }[];
  /** What approving would post now; null once decided or when it would be refused (`problem`). */
  values: SalesReturnFigures | null;
  problem: string | null;
}

interface Props {
  view: SalesReturnView | null | undefined;
  loading: boolean;
  /** Value of the request as submitted. */
  amount: number | null;
}

export function SalesReturnApprovalSummary({ view, loading, amount }: Props) {
  const { t } = useTranslation(['approvals', 'deliveryReturn']);
  if (!view) return <p className="text-xs text-muted-foreground">{t(loading ? 'detail.salesReturn.loading' : 'detail.salesReturn.unavailable')}</p>;
  const valueMoved = view.values !== null && amount !== null && Number(view.values.totalReturn) !== amount;

  return (
    <div className="space-y-2 text-xs">
      <p>
        <span className="text-muted-foreground">{t('detail.fields.customer')}</span> <span className="font-medium text-foreground">{view.customerName}</span>
        <span className="text-muted-foreground"> · {t(view.deliveryReturn ? 'deliveryReturn:form.note' : 'detail.salesReturn.invoice')}</span> <span className="font-mono font-medium text-foreground">{view.invoiceNumber}</span>
      </p>
      {view.reason && <p><span className="text-muted-foreground">{t('detail.salesReturn.reason')}</span> {view.reason}</p>}
      <ul className="divide-y divide-border rounded-lg border border-border" aria-label={t('detail.salesReturn.items')}>
        {view.lines.map((line, i) => (
          <li key={i} className="flex items-start justify-between gap-3 px-3 py-2">
            <span className="min-w-0 break-words text-foreground">
              <span className="font-medium">{line.itemName}</span>
              <span className="block text-muted-foreground">
                {line.warehouse ? t('detail.salesReturn.restockTo', { warehouse: line.warehouse }) : t(line.restock ? 'detail.salesReturn.restock' : 'detail.salesReturn.noRestock')}
              </span>
              {line.deliveredFrom && <span className="block text-warning-text">{t('detail.salesReturn.otherWarehouse', { warehouse: line.deliveredFrom })}</span>}
            </span>
            <span className="shrink-0 text-right font-mono tabular-nums text-muted-foreground">
              {formatNumber(line.quantity, { maxDecimals: 3 })} {line.unit}
              {line.total !== null && <span className="block text-foreground">{formatRupiah(Number(line.total))}</span>}
            </span>
          </li>
        ))}
      </ul>
      {(view.values || view.problem) && (
        <SalesReturnPreviewPanel className="text-xs" state={{ preview: view.values ?? undefined, error: view.problem, loading: false, current: true }} />
      )}
      {amount !== null && (view.values === null || valueMoved) && (
        <p className={valueMoved ? 'text-warning-text' : 'text-muted-foreground'}>{t('detail.salesReturn.submittedValue', { value: formatRupiah(amount) })}</p>
      )}
    </div>
  );
}
