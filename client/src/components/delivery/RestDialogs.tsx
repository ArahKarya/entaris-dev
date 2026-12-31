/** Asks before the rest of a Surat Jalan is closed or reopened, with what it changes in the books. */
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog, DateInput, Field } from '@/components/shared';
import { formatDate, formatRupiah, LOCALE } from '@/lib/format';
import { todayLocal } from '@/lib/date';
import { REST_CLOSE_KINDS, REST_REASON_MIN, restText, type DeliveryRest, type RestClosure, type RestCloseKind, type RestItem } from './deliveryRest';
import { useDeliveryRest } from './useDeliveryRest';

interface CloseRestDialogProps {
  noteId: string;
  doNumber: string;
  rest: DeliveryRest;
  items: readonly RestItem[];
  onClose: () => void;
}

export function CloseRestDialog({ noteId, doNumber, rest, items, onClose }: CloseRestDialogProps) {
  const { t } = useTranslation('delivery');
  const { change } = useDeliveryRest(noteId);
  const [kind, setKind] = useState<RestCloseKind>('SHORT');
  const [date, setDate] = useState(() => todayLocal());
  const name = useId();
  const unpriced = rest.lines.some((l) => l.problem);
  const vat = formatRupiah(Number(rest.vat));

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('rest.close.title', { number: doNumber })}
      description={t('rest.close.description', { rest: restText(rest.lines.map((l) => ({ ...l, quantity: l.open })), items, LOCALE) })}
      confirmLabel={t('rest.close.confirm')}
      confirmDisabled={!date}
      requireReason={{ label: t('rest.reason'), minLength: REST_REASON_MIN }}
      onConfirm={(reason) => change.mutateAsync({ action: 'close', kind, date, reason: reason ?? '' })}
    >
      <div className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium text-foreground">{t('rest.kind')}</legend>
          {REST_CLOSE_KINDS.map((value) => (
            <label key={value} className="flex cursor-pointer items-start gap-2 text-sm max-sm:min-h-11">
              <input type="radio" name={name} value={value} checked={kind === value} onChange={() => setKind(value)} className="mt-1 accent-primary" />
              <span>
                <span className="font-medium text-foreground">{t(`rest.kinds.${value}`)}</span>
                <span className="block text-xs text-muted-foreground">{t(`rest.kindHints.${value}`)}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <Field label={t('rest.date')}>{(c) => <DateInput id={c.id} value={date} onChange={setDate} max={todayLocal()} />}</Field>
        <div role="status" className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-foreground">
          {unpriced ? t('rest.close.unpriced') : (
            <ul className="space-y-1">
              <li>{t('rest.close.revenue', { net: formatRupiah(Number(rest.net)) })}</li>
              {Number(rest.vat) > 0 && <li>{t(kind === 'SHORT' ? 'rest.close.vatShort' : 'rest.close.vatNotCharged', { vat })}</li>}
              <li>{t('rest.close.cost')}</li>
            </ul>
          )}
        </div>
      </div>
    </ConfirmDialog>
  );
}

interface ReopenRestDialogProps {
  noteId: string;
  closure: RestClosure;
  items: readonly RestItem[];
  onClose: () => void;
}

export function ReopenRestDialog({ noteId, closure, items, onClose }: ReopenRestDialogProps) {
  const { t } = useTranslation('delivery');
  const { change } = useDeliveryRest(noteId);
  const [date, setDate] = useState(() => todayLocal());
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t('rest.reopen.title')}
      description={t('rest.reopen.description', { rest: restText(closure.lines, items, LOCALE), date: formatDate(closure.closedDay) })}
      confirmLabel={t('rest.reopen.confirm')}
      confirmDisabled={!date}
      requireReason={{ label: t('rest.reason'), minLength: REST_REASON_MIN }}
      onConfirm={(reason) => change.mutateAsync({ action: 'reopen', closureId: closure.id, date, reason: reason ?? '' })}
    >
      <div className="space-y-4">
        <Field label={t('rest.date')}>{(c) => <DateInput id={c.id} value={date} onChange={setDate} max={todayLocal()} />}</Field>
        {Number(closure.vat) > 0 && (
          <p role="status" className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-foreground">{t('rest.reopen.vat', { vat: formatRupiah(Number(closure.vat)) })}</p>
        )}
      </div>
    </ConfirmDialog>
  );
}
