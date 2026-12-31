/**
 * The rest of a payment that no Invoice and no opening balance takes. It becomes a deposit when the user
 * saves (step 12 number 27); the two buttons are the other ways out before saving. A rest the form did
 * not foresee is refused by the server first (PAYMENT_OVERPAYMENT) and then shown here.
 */
import { useTranslation } from 'react-i18next';
import { CircleCheck } from 'lucide-react';
import { formatRupiah } from '@/lib/format';
import { ALLOCATION_TOLERANCE } from '@/lib/paymentAllocation';
import { Button } from '@/components/ui/button';

interface OverpaymentChoiceProps {
  /** The form's own estimate; 0 when only the server saw the rest. */
  excess: number;
  side: 'receivable' | 'payable';
  /** Missing: no other open Invoice has room. */
  onSpread?: () => void;
  onChangeAmount: () => void;
}

export function OverpaymentChoice({ excess, side, onSpread, onChangeAmount }: OverpaymentChoiceProps) {
  const { t } = useTranslation('paymentRest');
  const known = excess > ALLOCATION_TOLERANCE;
  return (
    <section aria-label={t('form.label')} className="space-y-3 rounded-lg border border-warning/30 bg-warning-subtle p-3">
      <p className="text-sm font-medium text-warning-text">{known ? t('form.title', { amount: formatRupiah(excess) }) : t('form.titleServer')}</p>
      <div className="flex items-start gap-2.5 rounded-md border border-primary bg-background px-3 py-2.5">
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
        <div>
          <p className="text-sm font-medium text-foreground">{t('form.deposit')}</p>
          <p className="text-xs text-muted-foreground">{t(side === 'receivable' ? 'form.depositCustomer' : 'form.depositSupplier')}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('form.other')}</span>
        {onSpread && <Button type="button" variant="outline" size="sm" className="h-11 sm:h-8" onClick={onSpread}>{t('form.spread')}</Button>}
        <Button type="button" variant="outline" size="sm" className="h-11 sm:h-8" onClick={onChangeAmount}>{t('form.changeAmount')}</Button>
      </div>
    </section>
  );
}
