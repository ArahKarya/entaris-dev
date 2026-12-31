/**
 * Asks before an Invoice with a line at Rp 0 is saved: a price that was forgotten would bill it for nothing.
 * Goods of a Surat Jalan are refused at Rp 0 by the form itself (rowsWithoutPrice), which then calls markEmpty.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared';

interface PricedLine { itemName?: string | null; rate?: number | string | null }

/** `isOpen`: for a form that stays mounted while closed, so the mark does not carry over to the next Invoice. */
export function useFreeItemsConfirm(isOpen = true) {
  const { t } = useTranslation('sales');
  const [pending, setPending] = useState<{ names: string[]; save: () => void } | null>(null);
  /** Set once asked, so the form can mark the empty prices. */
  const [asked, setAsked] = useState(false);
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen);
    setAsked(false);
  }

  const confirmFree = (lines: readonly PricedLine[], save: () => void) => {
    const names = lines.filter((line) => !!line.itemName?.trim() && !(Number(line.rate) > 0)).map((line) => line.itemName!.trim());
    if (names.length === 0) { save(); return; }
    setAsked(true);
    setPending({ names, save });
  };

  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => !open && setPending(null)}
      title={t('freeItems.title')}
      description={t('freeItems.description', { items: (pending?.names ?? []).join(', ') })}
      confirmLabel={t('freeItems.confirm')}
      cancelLabel={t('freeItems.back')}
      onConfirm={() => { setAsked(false); pending?.save(); }}
    />
  );
  return { confirmFree, markEmpty: () => setAsked(true), asked, dialog };
}
