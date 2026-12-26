// Allocation picker of the payment form (E4-R9 / E5-R5, PR-8.P7): every open Invoice of the party
// on the payment's side, pre-filled oldest first (lib/paymentAllocation.ts) and editable. The form
// sends the full list as `allocations`, so the server allocates exactly what is shown here. A rest
// the party's balance without an Invoice cannot take is refused unless the user makes it a deposit
// (decision #12): OverpaymentChoice.
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { formatDate, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { NumberInput } from '@/components/ui/number-input';
import {
  ALLOCATION_TOLERANCE,
  invalidAllocationIds,
  isAllocatable,
  type AllocationLines,
  type AllocationSummary,
  type OpenInvoiceRow,
} from '@/lib/paymentAllocation';

export type AllocationSide = 'receivable' | 'payable';
export type AllocationMode = 'fifo' | 'invoice' | 'manual';

interface AllocationPickerProps {
  invoices: readonly OpenInvoiceRow[];
  paymentDate: string;
  amount: number;
  lines: AllocationLines;
  /** Whether the lines follow the oldest-first proposal or the Invoice the form was opened from, or were typed. */
  mode: AllocationMode;
  summary: AllocationSummary;
  side: AllocationSide;
  onLinesChange: (lines: AllocationLines) => void;
  onRefill: () => void;
}

export function AllocationPicker({
  invoices, paymentDate, amount, lines, mode, summary, side, onLinesChange, onRefill,
}: AllocationPickerProps) {
  const { t } = useTranslation('finance');
  const invalid = invalidAllocationIds(invoices, lines, paymentDate);

  const setLine = (id: string, value: number) => onLinesChange({ ...lines, [id]: value });
  const toggle = (inv: OpenInvoiceRow, checked: boolean) => {
    if (!checked) return setLine(inv.id, 0);
    // A newly ticked Invoice takes what the payment has left, up to its outstanding.
    const left = Math.max(0, summary.remainder);
    const outstanding = Number(inv.outstanding);
    setLine(inv.id, left > 0 ? Math.min(left, outstanding) : outstanding);
  };

  return (
    <section aria-label={t('paymentModal.allocation.section')} className="space-y-2 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-foreground">{t('paymentModal.allocation.legend')}</p>
          <p className="text-xs text-muted-foreground">
            {t(`paymentModal.allocation.${mode}Hint`)}
          </p>
        </div>
        {mode !== 'fifo' && (
          <Button type="button" variant="ghost" size="sm" className="h-11 sm:h-8" onClick={onRefill}>
            <RefreshCw aria-hidden /> {t('paymentModal.allocation.refill')}
          </Button>
        )}
      </div>

      <div
        role="region"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        aria-label={t('paymentModal.openInvoicesList')}
        className="max-h-64 space-y-1.5 overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {invoices.map((inv) => {
          const allocatable = isAllocatable(inv, paymentDate);
          const value = lines[inv.id] ?? 0;
          const rowInvalid = invalid.has(inv.id);
          return (
            <div
              key={inv.id}
              role="group"
              aria-label={inv.invoiceNumber}
              className="grid grid-cols-[auto_1fr_8.5rem] items-center gap-2 text-xs"
            >
              <Checkbox
                aria-label={t('paymentModal.allocation.rowSelect', { number: inv.invoiceNumber })}
                checked={value > 0}
                disabled={!allocatable && value <= 0}
                onCheckedChange={(v) => toggle(inv, v === true)}
              />
              <div className="min-w-0">
                <span className="block truncate font-medium text-foreground">{inv.invoiceNumber}</span>
                <span className="block text-muted-foreground">
                  {formatDate(inv.date)} · {t('paymentModal.allocation.outstanding', { amount: formatRupiah(Number(inv.outstanding)) })}
                  {!allocatable && ` · ${t('paymentModal.allocation.afterPayment')}`}
                </span>
              </div>
              <NumberInput
                step="0.01"
                aria-label={t('paymentModal.allocation.rowAmount', { number: inv.invoiceNumber })}
                aria-invalid={rowInvalid || undefined}
                value={value > 0 ? value : ''}
                onChange={(e) => setLine(inv.id, e.target.value === '' ? 0 : Math.max(0, Number(e.target.value)))}
                disabled={!allocatable && value <= 0}
                placeholder="0"
                min={0}
                inputMode="decimal"
                className={cn('num h-10 text-right md:h-8', rowInvalid && 'border-danger text-danger-text')}
              />
            </div>
          );
        })}
      </div>

      {invalid.size > 0 && (
        <p role="alert" className="text-xs text-danger-text">{t('paymentModal.allocation.rowInvalid')}</p>
      )}

      {amount > 0 && (
        <dl className="space-y-1 border-t border-border pt-2 text-sm">
          <SummaryRow label={t('paymentModal.allocation.allocated')} value={summary.allocated} />
          {summary.remainder >= -ALLOCATION_TOLERANCE && (
            <>
              {summary.toOpening > 0 && (
                <SummaryRow
                  label={side === 'receivable' ? t('paymentModal.allocation.toOpeningReceivable') : t('paymentModal.allocation.toOpeningPayable')}
                  value={summary.toOpening}
                />
              )}
              <SummaryRow
                label={t('paymentModal.allocation.excess')}
                value={summary.excess}
                tone={summary.excess > ALLOCATION_TOLERANCE ? 'warning' : 'muted'}
              />
            </>
          )}
        </dl>
      )}
      {amount > 0 && summary.remainder < -ALLOCATION_TOLERANCE && (
        <p role="alert" className="text-xs text-danger-text">
          {t('paymentModal.allocation.overAmount', { amount: formatRupiah(-summary.remainder) })}
        </p>
      )}
    </section>
  );
}

function SummaryRow({ label, value, tone = 'default' }: { label: string; value: number; tone?: 'default' | 'warning' | 'muted' }) {
  return (
    <div className="flex justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn('num font-semibold', tone === 'warning' && 'text-warning-text', tone === 'muted' && 'text-muted-foreground')}>
        {formatRupiah(value)}
      </dd>
    </div>
  );
}

interface OverpaymentChoiceProps {
  /** The rest the Invoices and the opening balance leave (client estimate, or the server's refusal). */
  excess: number;
  side: AllocationSide;
  depositChosen: boolean;
  onChange: (depositChosen: boolean) => void;
}

/** "Make it a deposit" for a rest that would otherwise be refused (PAYMENT_OVERPAYMENT). */
export function OverpaymentChoice({ excess, side, depositChosen, onChange }: OverpaymentChoiceProps) {
  const { t } = useTranslation('finance');
  const options = [
    {
      value: false,
      title: t('paymentModal.overpayment.reject'),
      description: t('paymentModal.overpayment.rejectHint'),
    },
    {
      value: true,
      title: side === 'receivable' ? t('paymentModal.overpayment.depositCustomer') : t('paymentModal.overpayment.depositSupplier'),
      description: side === 'receivable'
        ? t('paymentModal.overpayment.depositHintCustomer', { amount: formatRupiah(excess) })
        : t('paymentModal.overpayment.depositHintSupplier', { amount: formatRupiah(excess) }),
    },
  ];
  return (
    <fieldset className="space-y-2 rounded-lg border border-warning/30 bg-warning-subtle p-3">
      <legend className="sr-only">{t('paymentModal.overpayment.legend')}</legend>
      <p className="text-sm font-medium text-warning-text">
        {excess > ALLOCATION_TOLERANCE
          ? t('paymentModal.overpayment.title', { amount: formatRupiah(excess) })
          : t('paymentModal.overpayment.titleServer')}
      </p>
      {options.map((o) => (
        <label
          key={String(o.value)}
          className={cn(
            'grid cursor-pointer grid-cols-[auto_1fr] items-start gap-x-2.5 rounded-md border bg-background px-3 py-2.5 transition-colors',
            'focus-within:ring-2 focus-within:ring-ring',
            depositChosen === o.value ? 'border-primary' : 'border-border hover:bg-accent',
          )}
        >
          <input
            type="radio"
            name="payment-overpayment"
            checked={depositChosen === o.value}
            onChange={() => onChange(o.value)}
            className="row-span-2 mt-1 size-4 accent-primary"
          />
          <span className="text-sm font-medium text-foreground">{o.title}</span>
          <span className="text-xs text-muted-foreground">{o.description}</span>
        </label>
      ))}
    </fieldset>
  );
}
