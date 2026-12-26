import { toNumber, type NumericInput } from './format';

export interface SettledInvoice {
  status: string;
  grandTotal: NumericInput;
  outstanding: NumericInput;
  returnedAmount?: NumericInput;
  adjustedAmount?: NumericInput;
}

const num = (v: NumericInput) => toNumber(v) ?? 0;

/**
 * Money paid on an invoice of a list. Returns and receivable adjustments lower the outstanding
 * without a payment, and a cancelled invoice has no payment left while its outstanding is 0.
 */
export function invoiceAmountPaid(inv: SettledInvoice): number {
  if (inv.status === 'Cancelled') return 0;
  const paid = num(inv.grandTotal) - num(inv.outstanding) - num(inv.returnedAmount) - num(inv.adjustedAmount);
  return Math.round(paid * 100) / 100;
}
