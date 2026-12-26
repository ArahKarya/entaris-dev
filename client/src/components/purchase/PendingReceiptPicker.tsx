/** The STTs of the chosen Supplier that still have something to bill, to load into the invoice. */
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox';
import { StatusBadge } from '@/components/shared';
import { formatDate, formatNumber } from '@/lib/format';
import { receiptLineRemainder, waitingRequestOf, type PendingReceipt } from './receipt-billing';

interface PendingReceiptPickerProps {
  receipts: PendingReceipt[];
  selectedIds: ReadonlySet<string>;
  onToggle: (receiptId: string) => void;
  /** The request being sent again: it does not wait for itself. */
  ownRequestId?: string | null;
}

export function PendingReceiptPicker({ receipts, selectedIds, onToggle, ownRequestId }: PendingReceiptPickerProps) {
  const { t } = useTranslation('purchasing');
  const qty = (v: number) => formatNumber(v, { maxDecimals: 3 });
  return (
    <div className="mt-2 space-y-1">
      <ul aria-label={t('invoiceForm.pendingReceipts')} className="max-h-40 space-y-1 overflow-y-auto pr-1">
        {receipts.map((s) => {
          const waiting = waitingRequestOf(s, ownRequestId);
          return (
            <li key={s.id}>
              <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded bg-card px-2 py-1.5 text-xs text-foreground hover:bg-accent sm:min-h-0">
                <Checkbox className="mt-0.5" checked={selectedIds.has(s.id)} onCheckedChange={() => onToggle(s.id)} />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex flex-wrap items-center gap-1.5">
                    {t('invoiceForm.receiptOption', { number: s.sttNumber, date: formatDate(s.date), count: s.items?.length ?? 0 })}
                    {s.billingStatus === 'Partial' && <StatusBadge status="Partial" docType="goods_receipt" />}
                  </span>
                  {waiting && (
                    <span className="block font-medium text-warning-text">
                      {t('invoiceForm.receiptWaiting', { name: waiting.requestedBy, date: formatDate(waiting.requestedAt) })}
                    </span>
                  )}
                  {/* What is left to bill per STT line (E5-R12). */}
                  {(s.items ?? []).map((l) => (
                    <span key={l.id} className="block text-muted-foreground">
                      {t('invoiceForm.receiptLineRemainder', {
                        item: l.itemName ?? '—', remainder: qty(receiptLineRemainder(l)), quantity: qty(Number(l.quantity)), unit: l.unit ?? '',
                      })}
                    </span>
                  ))}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {receipts.length === 0 && <p className="text-xs text-info-text">{t('invoiceForm.noPendingReceipts')}</p>}
      {selectedIds.size > 0 && (
        <p className="text-xs text-info-text" role="status">{t('invoiceForm.receiptsSelected', { count: selectedIds.size })}</p>
      )}
    </div>
  );
}
