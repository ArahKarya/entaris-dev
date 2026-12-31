/* eslint-disable @typescript-eslint/no-explicit-any -- API payloads are untyped (same as the legacy drawer) */
/**
 * "Revisi Harga" dialog (purchase invoices only, E5-R13): per line the price and optionally
 * discount, PPN, PPh and deduction; the quantity is never revised. The server preview below shows
 * what posting would write. State lives in useInvoiceRevise.
 */
import { Trans, useTranslation } from 'react-i18next';
import { LOCALE } from '@/lib/format';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { NumberInput } from '@/components/ui/number-input';
import { Textarea } from '@/components/ui/textarea';
import { Field } from '@/components/shared';
import {
  FooterButton,
  FormDialogBody,
  FormDialogFooter,
  FormDialogHeader,
} from '@/components/sales-a/overlay-parts';
import { formDialogClass, formShellClass, numberInputClass } from '@/components/sales-a/overlay-classes';
import { VatTreatmentPicker } from '@/components/purchase/VatTreatmentPicker';
import { REVISE_FIELDS, isRevisable, revisesTreatment, type ReviseField } from './revise-price';
import type { InvoiceReviseState } from './useInvoiceRevise';
import type { VatTreatment } from '@/components/purchase/purchase-vat';
import { RevisionPreviewPanel } from './RevisionPreviewPanel';

interface InvoiceRevisePriceDialogProps {
  invoice: any;
  items: any[];
  state: InvoiceReviseState;
}

const fmt = (v: unknown) => Number(v ?? 0).toLocaleString(LOCALE, { maximumFractionDigits: 6 });

export function InvoiceRevisePriceDialog({ invoice, items, state }: InvoiceRevisePriceDialogProps) {
  const { t } = useTranslation('sales');
  const { t: tv } = useTranslation('vat');
  const { open, close, form, setField, setTreatment, regime, sharedPct, invalidLineIds, changedCount, reason, setReason, preview, pending, submit } = state;
  const fieldLabel = (f: ReviseField) => t(`invoiceRevisePriceDialog.fields.${f}`);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !pending && close()}>
      <DialogContent className={`${formDialogClass} sm:max-w-3xl`}>
        <form noValidate onSubmit={(e) => { e.preventDefault(); submit(); }} className={formShellClass}>
          <FormDialogHeader>
            <DialogTitle>{t('invoiceRevisePriceDialog.title')}</DialogTitle>
            <DialogDescription>
              {invoice.invoiceNumber} · {invoice.supplier?.name}
            </DialogDescription>
          </FormDialogHeader>

          <FormDialogBody className="space-y-3">
            <p className="rounded-lg border border-primary/30 bg-primary-subtle p-2.5 text-xs text-primary-subtle-foreground">
              <Trans t={t} i18nKey="invoiceRevisePriceDialog.explainer" components={{ strong: <strong /> }} />
            </p>
            <ul className="space-y-2">
              {items.map((it: any, index: number) => {
                const entry = form[it.id];
                const invalid = invalidLineIds.includes(it.id);
                const asksVat = isRevisable(it) && !!entry && revisesTreatment(it, entry, regime);
                return (
                  <li key={it.id} className="rounded-lg border border-border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">{it.itemName}</span>
                      <span className="text-[11px] text-muted-foreground">{Number(it.quantity).toLocaleString(LOCALE)} {it.unit}</span>
                    </div>
                    {!isRevisable(it) || !entry ? (
                      <p className="text-xs text-muted-foreground">{t('invoiceRevisePriceDialog.landedLine')}</p>
                    ) : (
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                        {REVISE_FIELDS.map((f) => (
                          <Field
                            key={f}
                            label={fieldLabel(f)}
                            hint={t('invoiceRevisePriceDialog.oldValue', { value: fmt(it[f]) })}
                            className={f === 'rate' ? 'col-span-2 sm:col-span-1' : undefined}
                          >
                            <NumberInput
                              step="0.01"
                              aria-label={t('invoiceRevisePriceDialog.fieldAria', { field: fieldLabel(f), name: it.itemName })}
                              aria-invalid={invalid || undefined}
                              value={entry[f]}
                              min={0}
                              max={f === 'rate' || f === 'potonganItem' ? undefined : 100}
                              onChange={(e) => setField(it.id, f, e.target.value)}
                              className={numberInputClass}
                            />
                          </Field>
                        ))}
                      </div>
                    )}
                    {asksVat && (
                      <Field
                        label={tv('purchase.label')}
                        hint={tv('purchase.revision.oldValue', { value: it.vatTreatment ? tv(`purchase.${it.vatTreatment as VatTreatment}`, { pct: fmt(it.vatSharePct) }) : tv('purchase.revision.none') })}
                        className="mt-2 sm:max-w-xs"
                      >
                        {(control) => (
                          <VatTreatmentPicker
                            id={control.id}
                            line={it.itemName}
                            value={entry.vatTreatment}
                            onChange={(v) => setTreatment(it.id, v)}
                            sharedPct={it.vatSharePct == null ? sharedPct : Number(it.vatSharePct)}
                            invalid={invalid && !entry.vatTreatment}
                          />
                        )}
                      </Field>
                    )}
                    {isRevisable(it) && entry && regime === 'PKP' && it.vatAmount == null && Number(entry.taxPct) > 0 && (
                      <p className="mt-1.5 text-xs text-muted-foreground">{tv('purchase.revision.oldLine')}</p>
                    )}
                    {invalid && <p role="alert" className="mt-1.5 text-xs text-danger-text">{asksVat && !entry.vatTreatment ? tv('purchase.missing', { n: index + 1 }) : t('invoiceRevisePriceDialog.invalidLine')}</p>}
                  </li>
                );
              })}
            </ul>
            <RevisionPreviewPanel state={preview} emptyText={t('invoiceRevisePriceDialog.previewEmpty')} />
            <Field label={t('invoiceRevisePriceDialog.reason')} required>
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder={t('invoiceRevisePriceDialog.reasonPlaceholder')}
              />
            </Field>
          </FormDialogBody>

          <FormDialogFooter>
            <DialogClose asChild>
              <FooterButton variant="ghost" disabled={pending}>{t('invoiceRevisePriceDialog.cancel')}</FooterButton>
            </DialogClose>
            <FooterButton type="submit" loading={pending} disabled={changedCount === 0 || !!preview.error}>
              {pending ? t('invoiceRevisePriceDialog.saving') : t('invoiceRevisePriceDialog.save')}
            </FooterButton>
          </FormDialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
