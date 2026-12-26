// The bodies the payment form sends. They are plain functions so that the server's contract test
// (server/src/__tests__/paymentFormContract.test.ts) runs them through the real schemas: a component
// test mocks the API and cannot see a body the server refuses. Relative imports only, for that test.
import {
  allocationPayload, overpaymentMode, summarizeAllocation, type AllocationLines, type OpenInvoiceRow,
} from './paymentAllocation';

export type PaymentFormType = 'Receive' | 'Pay' | 'VendorRefund' | 'CustomerRefund';

export interface PaymentSplitInput {
  accountId: string;
  amount: number | '';
  notes: string;
}

export interface PaymentFormValues {
  date: string;
  partyId: string;
  amount: number;
  paymentType: PaymentFormType;
  /** The cash/bank account; in split mode the split on a cash account. */
  accountId: string;
  referenceNo: string;
  notes: string;
  openInvoices: readonly OpenInvoiceRow[];
  allocationLines: AllocationLines;
  depositChosen: boolean;
  /** null = not split. */
  splits: readonly PaymentSplitInput[] | null;
  refundSourcePaymentId: string;
}

const isRefundType = (type: PaymentFormType): boolean => type === 'VendorRefund' || type === 'CustomerRefund';

/** POST /payments. */
export function paymentBody(v: PaymentFormValues) {
  const base = {
    date: v.date,
    partyId: v.partyId,
    amount: v.amount,
    paymentType: v.paymentType,
    accountId: v.accountId,
    referenceNo: v.referenceNo || null,
    notes: v.notes || null,
  };
  if (isRefundType(v.paymentType)) return { ...base, refundSourcePaymentId: v.refundSourcePaymentId };
  const { remainder } = summarizeAllocation({ amount: v.amount, lines: v.allocationLines, openingOutstanding: 0 });
  return {
    ...base,
    // Always the full list (an empty one included), so the server allocates exactly what was shown.
    allocations: allocationPayload(v.openInvoices, v.allocationLines, v.paymentType === 'Receive' ? 'SalesInvoice' : 'PurchaseInvoice'),
    overpayment: overpaymentMode(remainder, v.depositChosen),
    ...(v.splits
      ? { splits: v.splits.map((sp) => ({ accountId: sp.accountId, amount: Number(sp.amount), notes: sp.notes || null })) }
      : {}),
  };
}

/** POST /vendor-deposits/:id/refund and /customer-deposits/:id/refund: money back, nothing offset. */
export function depositRefundBody(v: { date: string; amount: number; accountId: string; notes: string | null }) {
  return { date: v.date, cashAmount: v.amount, offsetAmount: 0, cashAccountId: v.accountId, notes: v.notes };
}
