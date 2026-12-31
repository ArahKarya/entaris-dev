/** "Isi Harga": prices of a posted Surat Jalan whose lines come from no Sales Order. No stock moves. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { FooterButton, FormDialogBody, FormDialogFooter, FormDialogHeader, FormError } from '@/components/sales-a/overlay-parts';
import { formDialogClass, formShellClass } from '@/components/sales-a/overlay-classes';
import { formatNumber } from '@/lib/format';
import { NotePriceFields } from './NotePriceFields';
import { priceFromLine, priceValues, typedTaxPct, type NotePrice } from './notePrices';
import { showsVat } from '@/components/sales-a/sales-vat';
import { useSalesVat } from '@/components/sales-a/useSalesVat';
import { useDeliveryRest } from './useDeliveryRest';

export interface PriceableItem {
  id: string;
  itemName: string;
  quantity: number | string;
  unit: string;
  salesOrderItemId?: string | null;
  price?: string | number | null;
  priceDiscount?: string | number | null;
  priceTaxPct?: string | number | null;
}

interface DeliveryPricesDialogProps {
  noteId: string;
  doNumber: string;
  /** Day of the note (YYYY-MM-DD…): the company's VAT status on it decides the VAT column. */
  noteDate: string;
  items: readonly PriceableItem[];
  onClose: () => void;
}

export function DeliveryPricesDialog({ noteId, doNumber, noteDate, items, onClose }: DeliveryPricesDialogProps) {
  const { t } = useTranslation('delivery');
  const { savePrices, priceError } = useDeliveryRest(noteId);
  const [typed, setTyped] = useState<Readonly<Record<string, NotePrice>>>(() => Object.fromEntries(items.map((i) => [i.id, priceFromLine(i)])));
  const own = items.filter((i) => !i.salesOrderItemId);
  const vat = useSalesVat(noteDate.slice(0, 10), false);
  const showVat = showsVat(vat, own.map((i) => typedTaxPct(typed[i.id])));

  const save = () => savePrices.mutate(own.map((i) => ({ deliveryOrderItemId: i.id, ...priceValues(typed[i.id]) })), { onSuccess: onClose });

  return (
    <Dialog open onOpenChange={(open) => !open && !savePrices.isPending && onClose()}>
      <DialogContent className={`${formDialogClass} sm:max-w-xl`}>
        <form noValidate className={formShellClass} onSubmit={(e) => { e.preventDefault(); save(); }}>
          <FormDialogHeader>
            <DialogTitle>{t('prices.title', { number: doNumber })}</DialogTitle>
            <DialogDescription>{t('prices.description')}</DialogDescription>
          </FormDialogHeader>
          <FormDialogBody className="space-y-4">
            <ul className="space-y-4">
              {items.map((item, index) => (
                <li key={item.id} className="space-y-1.5">
                  <p className="text-sm font-medium text-foreground">
                    {item.itemName}{' '}
                    <span className="font-normal tabular-nums text-muted-foreground">{formatNumber(item.quantity, { maxDecimals: 3 })} {item.unit}</span>
                  </p>
                  {item.salesOrderItemId ? (
                    <p className="text-xs text-muted-foreground">{t('prices.fromOrder')}</p>
                  ) : (
                    <NotePriceFields
                      row={index + 1}
                      value={typed[item.id]}
                      disabled={savePrices.isPending}
                      showVat={showVat}
                      onChange={(next) => setTyped((all) => ({ ...all, [item.id]: next }))}
                    />
                  )}
                </li>
              ))}
            </ul>
            {showVat && <p className="text-xs text-muted-foreground">{t('prices.taxHint')}</p>}
            <FormError>{priceError}</FormError>
          </FormDialogBody>
          <FormDialogFooter>
            <DialogClose asChild>
              <FooterButton variant="ghost" disabled={savePrices.isPending}>{t('prices.cancel')}</FooterButton>
            </DialogClose>
            <FooterButton type="submit" loading={savePrices.isPending}>{t('prices.save')}</FooterButton>
          </FormDialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
