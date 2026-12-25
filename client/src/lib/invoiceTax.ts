/**
 * Subtotal, PPN and PPh of an invoice, as GET /purchase/invoices/:id and /sales/invoices/:id send them
 * (server/src/services/invoiceTaxSummary.ts). The tax report uses the same formula. Never work these
 * out from a line's `amount` here: on a purchase line that amount already holds PPN and PPh.
 */
export interface InvoiceTaxSummary {
  subtotal: number;
  ppn: number;
  pph: number;
  /** The PPN rate is on the lines; false = one header rate (old invoices), or no PPN. */
  perLine: boolean;
}

export const NO_INVOICE_TAX: InvoiceTaxSummary = { subtotal: 0, ppn: 0, pph: 0, perLine: false };
