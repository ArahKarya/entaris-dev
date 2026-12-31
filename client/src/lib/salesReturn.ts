/** Payload of GET /sales-returns/:id and its figures, shared by the detail drawer and the credit note PDF. */
type Money = number | string;

export interface SalesReturnLine {
  id: string;
  itemName: string;
  quantity: Money;
  unit?: string | null;
  rate: Money;
  discount?: Money | null;
  amount: Money;
  restock?: boolean;
}

export interface SalesReturnDetail {
  id: string;
  returnNumber: string;
  date: string;
  status: string;
  reason?: string | null;
  notes?: string | null;
  subtotal: Money;
  taxAmount: Money;
  pphAmount: Money;
  totalReturn: Money;
  arReducedAmount: Money;
  creditCreatedAmount: Money;
  customer?: { id: string; name: string; address?: string | null; phone?: string | null } | null;
  salesInvoice?: { id: string; invoiceNumber: string; date?: string | null } | null;
  /** The source of a return before billing: it has a cost journal and no receivable. */
  deliveryOrder?: { id: string; doNumber: string } | null;
  buyerNoteNumber?: string | null;
  items: SalesReturnLine[];
  journal?: {
    entryNumber: string;
    items: { id: string; debit: Money; credit: Money; account?: { accountNumber: string; name: string } | null }[];
  } | null;
}

const cents = (n: number) => Math.round(n * 100) / 100;

/** `adjustment`: the share of the Invoice's discount and other charges, between the lines and the net value. */
export function salesReturnFigures(doc: SalesReturnDetail) {
  const gross = cents(doc.items.reduce((sum, it) => sum + Number(it.amount), 0));
  return {
    gross,
    adjustment: cents(Number(doc.subtotal) - gross),
    subtotal: Number(doc.subtotal),
    tax: Number(doc.taxAmount),
    pph: Number(doc.pphAmount),
    total: Number(doc.totalReturn),
    arReduced: Number(doc.arReducedAmount),
    credit: Number(doc.creditCreatedAmount),
  };
}
