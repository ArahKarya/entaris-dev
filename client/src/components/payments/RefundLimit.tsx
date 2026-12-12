// The refund limit of a source Receive / Pay (plan step 8 §2.6, PR-8.P5b): the rest no invoice or
// deposit took, plus what each invoice and the opening still hold net of earlier refunds. Read from
// GET /payments/:id `refundable`; the server re-checks it under the source lock on submit.
import { useTranslation } from 'react-i18next';
import { formatRupiah } from '@/lib/format';
import { Callout } from '../purchase-cash/ErrorAlert';

export interface RefundablePart {
  invoiceType: string;
  invoiceId: string;
  invoiceNumber: string | null;
  amount: string;
}

export interface Refundable {
  unallocated: string;
  invoices: RefundablePart[];
  openings: RefundablePart[];
  total: string;
}

interface RefundLimitProps {
  refundable: Refundable;
}

export function RefundLimit({ refundable }: RefundLimitProps) {
  const { t } = useTranslation('finance');
  const unallocated = Number(refundable.unallocated);
  const rows = [
    ...(unallocated > 0 ? [{ key: 'unallocated', label: t('refundLimit.unallocated'), amount: unallocated }] : []),
    ...refundable.invoices.map((p) => ({
      key: `inv-${p.invoiceId}`,
      label: t('refundLimit.invoice', { number: p.invoiceNumber ?? p.invoiceId }),
      amount: Number(p.amount),
    })),
    ...refundable.openings.map((p) => ({ key: `open-${p.invoiceType}`, label: t('refundLimit.opening'), amount: Number(p.amount) })),
  ];
  return (
    <Callout tone="info" icon={<span className="sr-only">{t('paymentModal.srInfo')}</span>}>
      <p className="mb-1 font-medium">
        {t('refundLimit.total')} <span className="num">{formatRupiah(Number(refundable.total))}</span>
      </p>
      {rows.length === 0 ? (
        <p className="text-xs">{t('refundLimit.nothing')}</p>
      ) : (
        <ul aria-label={t('refundLimit.parts')} className="space-y-1 text-xs">
          {rows.map((r) => (
            <li key={r.key} className="flex justify-between gap-2">
              <span>{r.label}</span>
              <span className="num shrink-0">{formatRupiah(r.amount)}</span>
            </li>
          ))}
        </ul>
      )}
    </Callout>
  );
}
