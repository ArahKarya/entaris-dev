/**
 * A vendor payment request that pays a purchase invoice instead of a new expense: the invoice and
 * amount in the form (in place of the expense lines), and the invoice on the detail page.
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, toNumber } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, StatusBadge } from '@/components/shared';
import { ComboField } from '@/components/fixed-assets/ComboField';
import { MoneyInput } from './MoneyInput';
import { formatMoney, type RequestInvoice } from './payment-request';

export interface InvoiceTarget {
  /** False: the request books expense lines. */
  enabled: boolean;
  invoiceId: string;
  amount: number | null;
}

export type InvoiceTargetErrors = Partial<Record<'invoiceId' | 'invoiceAmount', string>>;

/** Same open statuses as services/paymentRequest/invoicePayment.ts. */
const OPEN_STATUSES = ['Submitted', 'PartiallyPaid', 'Overdue'];
const TOLERANCE = 0.01;
const left = (inv: RequestInvoice | undefined) => toNumber(inv?.outstanding) ?? 0;

/** Largest amount left first, so a cut list never drops an open invoice for a paid one. */
const openInvoicesQuery = (partyId: string) => ({
  queryKey: ['payment-request-invoices', partyId],
  queryFn: async () => {
    const { data } = await api.get<{ data: RequestInvoice[] }>('/purchase/invoices', { params: { partyId, sort: '-outstanding', limit: 500 } });
    return data.data.filter((i) => OPEN_STATUSES.includes(i.status) && left(i) > TOLERANCE);
  },
  enabled: !!partyId,
});

export function PaysSwitch({ value, onChange }: { value: boolean; onChange: (paysInvoice: boolean) => void }) {
  const { t } = useTranslation('finance');
  return (
    <div role="group" aria-label={t('requestInvoice.modeLabel')} className="flex flex-wrap gap-2 sm:col-span-2">
      {([false, true] as const).map((mode) => (
        <Button key={String(mode)} type="button" size="sm" variant={value === mode ? 'secondary' : 'outline'} aria-pressed={value === mode} onClick={() => onChange(mode)}>
          {t(mode ? 'requestInvoice.mode.invoice' : 'requestInvoice.mode.expense')}
        </Button>
      ))}
    </div>
  );
}

interface FieldsProps {
  partyId: string;
  value: InvoiceTarget;
  onChange: (value: InvoiceTarget) => void;
  errors: InvoiceTargetErrors;
}

export function InvoicePaymentFields({ partyId, value, onChange, errors }: FieldsProps) {
  const { t } = useTranslation('finance');
  const { data: invoices = [], isLoading } = useQuery(openInvoicesQuery(partyId));
  const chosen = invoices.find((i) => i.id === value.invoiceId);
  const over = !!chosen && (value.amount ?? 0) > left(chosen);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('requestInvoice.title')}</CardTitle>
        <CardDescription>{t('requestInvoice.hint')}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 sm:grid-cols-2">
        <ComboField
          label={t('requestInvoice.invoice')}
          required
          value={value.invoiceId}
          onChange={(invoiceId) => {
            const invoice = invoices.find((i) => i.id === invoiceId);
            onChange({ ...value, invoiceId, amount: invoice ? left(invoice) : null });
          }}
          options={invoices.map((i) => ({
            value: i.id,
            label: i.invoiceNumber,
            hint: t('requestInvoice.option', { date: formatDate(i.date), outstanding: formatMoney(i.outstanding) }),
          }))}
          loading={isLoading}
          placeholder={t(partyId ? 'requestInvoice.placeholder' : 'requestInvoice.supplierFirst')}
          error={errors.invoiceId}
        />
        <Field
          label={t('requestInvoice.amount')}
          required
          hint={chosen ? t('requestInvoice.outstandingHint', { outstanding: formatMoney(chosen.outstanding) }) : undefined}
          error={over ? t('requestInvoice.errors.over') : errors.invoiceAmount}
        >
          <MoneyInput value={value.amount} onChange={(amount) => onChange({ ...value, amount })} />
        </Field>
      </CardContent>
    </Card>
  );
}

export function InvoicePaymentCard({ invoice, amount }: { invoice: RequestInvoice; amount: number }) {
  const { t } = useTranslation('finance');
  const rows = [
    [t('requestInvoice.date'), formatDate(invoice.date)],
    [t('requestInvoice.grandTotal'), formatMoney(invoice.grandTotal)],
    [t('requestInvoice.outstanding'), formatMoney(invoice.outstanding)],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('requestInvoice.title')}</CardTitle>
        <CardDescription>{t('requestInvoice.hint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="flex flex-wrap items-center gap-2 font-medium text-foreground">
          {invoice.invoiceNumber}
          <StatusBadge status={invoice.status} docType="purchase_invoice" />
        </p>
        <dl className="space-y-1.5">
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="num text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="flex justify-between border-t border-border pt-3">
          <span className="text-muted-foreground">{t('requestInvoice.amount')}</span>
          <span className="num font-semibold text-foreground">{formatMoney(amount)}</span>
        </p>
      </CardContent>
    </Card>
  );
}
