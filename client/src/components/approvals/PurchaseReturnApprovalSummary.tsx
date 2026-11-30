/**
 * Queued Retur Pembelian (approval payload = POST /purchase/returns body): the payload names only
 * line ids and quantities, so the lines are resolved through the eligible route of its source.
 * Values are estimates; the approval recomputes them from the source when it posts.
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatNumber, formatRupiah } from '@/lib/format';
import { lineKey, type EligibleReturnSource, type PurchaseReturnItemBody } from '../purchase/purchase-return-lines';

interface Props {
  payload: {
    purchaseInvoiceId?: string | null;
    goodsReceiptId?: string | null;
    reason?: string | null;
    items?: PurchaseReturnItemBody[];
  };
}

export function PurchaseReturnApprovalSummary({ payload }: Props) {
  const { t } = useTranslation('approvals');
  const sourceId = payload.purchaseInvoiceId ?? payload.goodsReceiptId ?? '';
  const { data, isLoading } = useQuery({
    queryKey: ['purchase-return-eligible', sourceId],
    queryFn: async () => (await api.get<EligibleReturnSource>(`/purchase/returns/eligible/${sourceId}`)).data,
    enabled: !!sourceId,
  });
  const byKey = new Map((data?.lines ?? []).map((l) => [lineKey(l), l]));
  const items = payload.items ?? [];

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {t('detail.purchaseReturn.source')}{' '}
        <span className="font-mono font-medium text-foreground">{data?.source.number ?? '…'}</span>
        {data && <> · {data.source.supplier.name}</>}
      </p>
      {payload.reason && (
        <p className="text-xs"><span className="text-muted-foreground">{t('detail.purchaseReturn.reason')}</span> {payload.reason}</p>
      )}
      <div className="divide-y divide-border rounded-lg border border-border">
        {isLoading && <p className="px-3 py-2 text-xs text-muted-foreground">…</p>}
        {items.map((it, i) => {
          const line = byKey.get(it.purchaseInvoiceItemId ?? it.goodsReceiptItemId ?? '');
          const qty = Number(it.quantity ?? 0);
          return (
            <div key={i} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
              <span className="text-foreground">
                <span className="font-medium">{line?.itemName ?? '—'}</span>
                {line?.sttNumber && <span className="text-muted-foreground"> · {line.sttNumber}</span>}
              </span>
              <span className="font-mono tabular-nums text-muted-foreground">
                {formatNumber(qty, { maxDecimals: 3 })} {line?.unit ?? ''}
                {line && <> · {formatRupiah(Math.round(qty * line.apUnitValue * 100) / 100)}</>}
              </span>
            </div>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">{t('detail.purchaseReturn.note')}</p>
    </div>
  );
}
