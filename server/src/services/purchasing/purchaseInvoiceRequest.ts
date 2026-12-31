// A purchase Invoice that waits for approval: the checks before it is queued, what is stored and its amount.
import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { assertDateOrder } from '../../utils/dateOrder';
import type { CreatePurchaseInvoiceSchema } from '../../utils/schemas';
import { computePurchaseInvoiceTotals } from '../purchaseInvoiceCalc';
import { planPurchaseInvoiceLines } from '../purchaseInvoiceLineAccounts';
import { assertLinkedLinesMatch } from '../purchaseInvoiceMatch';
import { withPurchaseRates } from './purchaseLineVat';

/** The request as sent, with the rate the server filled in on lines that sent none. */
const payloadWithRates = <R extends { items: object[] }>(raw: R, items: readonly { taxPct?: number }[]): R => ({
  ...raw, items: raw.items.map((line, i) => (items[i]?.taxPct === undefined ? line : { ...line, taxPct: items[i].taxPct })),
});

/**
 * Runs the hard match rules and the line accounts, so an approver never gets a payload bound to fail, and fills in
 * the rates: the approver sees, and approval posts, these amounts. The payload carries no line amounts, so
 * `amount` is the grand total by the same helper the posting uses. `raw` is `body` before validation.
 */
export async function preparePurchaseInvoiceRequest<R extends { items: object[] }>(
  db: Prisma.TransactionClient, raw: R, body: z.infer<typeof CreatePurchaseInvoiceSchema>,
): Promise<{ payload: R; amount: number }> {
  assertDateOrder('invoiceDue', body.date, body.dueDate);
  const { lines } = await assertLinkedLinesMatch(db, body);
  const items = await withPurchaseRates(db, body.date, lines);
  await planPurchaseInvoiceLines(db, { ...body, items });
  return { payload: payloadWithRates(raw, items), amount: computePurchaseInvoiceTotals({ ...body, items }).grandTotal.toNumber() };
}
