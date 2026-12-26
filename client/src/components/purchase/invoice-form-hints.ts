/**
 * Why the purchase invoice cannot be saved yet, one point at a time in the order of the form, and what
 * is asked before it is saved.
 */
import i18n from '@/i18n';
import type { InvoiceItem } from './invoice-item';
import type { MatchResult } from './three-way-match';
import { waitingRequestOf, type PendingReceipt } from './receipt-billing';


/** First line that misses its name, quantity or price; null when every line has them. */
export function incompleteLineHint(items: readonly Pick<InvoiceItem, 'itemName' | 'timbanganDiterima' | 'rate'>[]): string | null {
  for (const [index, item] of items.entries()) {
    const missing = !item.itemName.trim() ? 'item' : !(item.timbanganDiterima > 0) ? 'qty' : item.rate === 0 ? 'price' : null;
    if (missing) return i18n.t(`purchasing:invoiceForm.footer.${missing}`, { n: index + 1 });
  }
  return null;
}

/** Differences from the PO and STT that are allowed, one sentence per kind. */
export function matchQuestions(match: MatchResult | null | undefined): string[] {
  if (match?.status !== 'variance') return [];
  const { qtyVariance, priceVariance, taxVariance = 0 } = match.summary;
  return [
    ...(qtyVariance > 0 ? [i18n.t('purchasing:invoiceForm.questions.qty', { count: qtyVariance })] : []),
    ...(priceVariance > 0 ? [i18n.t('purchasing:invoiceForm.questions.price', { count: priceVariance })] : []),
    ...(taxVariance > 0 ? [i18n.t('purchasing:invoiceForm.questions.tax', { count: taxVariance })] : []),
  ];
}

/** The chosen STTs that another waiting request already bills. */
export function waitingQuestions(receipts: readonly PendingReceipt[], items: readonly InvoiceItem[], ownRequestId?: string | null): string[] {
  const billed = new Set(items.map((i) => i.goodsReceiptItemId));
  const waiting = receipts.flatMap((stt) => {
    const request = waitingRequestOf({ ...stt, items: stt.items?.filter((l) => billed.has(l.id)) }, ownRequestId);
    return request ? [{ number: stt.sttNumber, who: request.requestedBy }] : [];
  });
  if (waiting.length === 0) return [];
  return [i18n.t('purchasing:invoiceForm.questions.waiting', {
    numbers: waiting.map((w) => w.number).join(', '),
    who: [...new Set(waiting.map((w) => w.who))].join(', '),
  })];
}
