/**
 * Shared shapes for payment allocation details:
 *  - PAYMENT_ALLOCATION_PAYMENT_SELECT: the payment fields an invoice detail returns per allocation
 *    (account, splits, notes, status), identical for sales and purchase invoices so the
 *    "Rincian Pembayaran" block and the invoice PDF can split cash vs. deductions.
 *  - withAllocationInvoiceNumbers: resolves the polymorphic (invoiceType, invoiceId) pair of each
 *    allocation to its invoice number for the payment detail. A Receive/Pay remainder that took the
 *    party's opening (OpeningReceivable / OpeningPayable / OpeningUnassigned, invoiceId = the party,
 *    services/ledger/partyOpeningConsumption.ts) has no number; the client labels it by type.
 *  - foldRefundRowsIntoSources: an invoice detail shows each payment's net settlement; a refund's
 *    negative row (plan step 8 §2.6) is subtracted from its source payment's row there.
 *  - netOfRefundRows: the same fold for a payment detail, per target, so a Receive/Pay shows what it
 *    still settles, as the invoice detail does.
 *  - withCashAccountFlags: marks the payment account and each split account `isCash` by the CASH
 *    role, by id (systemAccounts.getCashAccountIds), so the client tells cash from deductions (E4-R13)
 *    without guessing from account numbers.
 *  - foldRevisionCreditRows: a purchase invoice's Supplier credit from a price revision (PR-8.P9) as
 *    one row of its net (its negative row less the parts released), marked isRevisionCredit.
 */
import { Prisma, type PrismaClient } from '@prisma/client';

const ACCOUNT_SELECT = { id: true, accountNumber: true, name: true, rootType: true } as const;

export const PAYMENT_ALLOCATION_PAYMENT_SELECT = {
  id: true,
  paymentNumber: true,
  date: true,
  amount: true,
  referenceNo: true,
  notes: true,
  status: true,
  paymentType: true,
  sourcePaymentId: true,
  account: { select: ACCOUNT_SELECT },
  splits: { select: { id: true, amount: true, notes: true, account: { select: ACCOUNT_SELECT } } },
} satisfies Prisma.PaymentSelect;

export interface AllocationRef {
  invoiceType: string;
  invoiceId: string;
}

type InvoiceLookupDb = {
  salesInvoice: Pick<PrismaClient['salesInvoice'], 'findMany'>;
  purchaseInvoice: Pick<PrismaClient['purchaseInvoice'], 'findMany'>;
};

function idsOfType(allocations: readonly AllocationRef[], type: string): string[] {
  return Array.from(new Set(allocations.filter((a) => a.invoiceType === type).map((a) => a.invoiceId)));
}

/** Returns new allocation objects with `invoiceNumber` (null when the invoice no longer exists). */
export async function withAllocationInvoiceNumbers<T extends AllocationRef>(
  db: InvoiceLookupDb,
  allocations: readonly T[],
): Promise<Array<T & { invoiceNumber: string | null }>> {
  const salesIds = idsOfType(allocations, 'SalesInvoice');
  const purchaseIds = idsOfType(allocations, 'PurchaseInvoice');
  const select = { id: true, invoiceNumber: true } as const;
  const [sales, purchases] = await Promise.all([
    salesIds.length ? db.salesInvoice.findMany({ where: { id: { in: salesIds } }, select }) : [],
    purchaseIds.length ? db.purchaseInvoice.findMany({ where: { id: { in: purchaseIds } }, select }) : [],
  ]);
  const numbers = new Map<string, string>([
    ...sales.map((r) => [`SalesInvoice:${r.id}`, r.invoiceNumber] as const),
    ...purchases.map((r) => [`PurchaseInvoice:${r.id}`, r.invoiceNumber] as const),
  ]);
  return allocations.map((a) => ({ ...a, invoiceNumber: numbers.get(`${a.invoiceType}:${a.invoiceId}`) ?? null }));
}

export interface InvoiceAllocationRow {
  paymentId: string;
  allocatedAmount: Prisma.Decimal | number | string;
  payment: { sourcePaymentId?: string | null };
}

/**
 * The append-only model keeps a refunded payment's row whole and gives the refund a negative row of
 * its own. The invoice detail (Rincian Pembayaran, the invoice PDF, the drawer timeline) lists what
 * each payment still settles, as it did when a refund cut the source row down: a refund row is
 * subtracted from its source payment's row, and a source refunded in full drops out. A negative row
 * whose source is not in the list stays as it is. Returns new objects; the input is not changed.
 */
export function foldRefundRowsIntoSources<T extends InvoiceAllocationRow>(rows: readonly T[]): T[] {
  const isRefundRow = (r: T) => Boolean(r.payment.sourcePaymentId) && new Prisma.Decimal(r.allocatedAmount.toString()).isNegative();
  const sourceIds = new Set(rows.filter((r) => !isRefundRow(r)).map((r) => r.paymentId));
  const refunded = new Map<string, Prisma.Decimal>();
  for (const r of rows) {
    if (!isRefundRow(r) || !sourceIds.has(r.payment.sourcePaymentId!)) continue;
    const key = r.payment.sourcePaymentId!;
    refunded.set(key, (refunded.get(key) ?? new Prisma.Decimal(0)).plus(r.allocatedAmount.toString()));
  }
  return rows.flatMap((r) => {
    if (isRefundRow(r) && sourceIds.has(r.payment.sourcePaymentId!)) return [];
    const back = refunded.get(r.paymentId);
    if (!back) return [r];
    // A source with more rows on this invoice takes what one row cannot hold on the next.
    const net = new Prisma.Decimal(r.allocatedAmount.toString()).plus(back);
    refunded.set(r.paymentId, Prisma.Decimal.min(net, 0));
    return net.gt(0) ? [{ ...r, allocatedAmount: net }] : [];
  });
}

type AllocationAmountRow = AllocationRef & { allocatedAmount: Prisma.Decimal | number | string };

/**
 * A payment's own active rows less the negative rows of its active refunds, per target (invoice or
 * opening bucket), by the rule of foldRefundRowsIntoSources: a row refunded in full drops out. Rows
 * of a payment without refunds come back as they are. Returns new objects in the input order.
 */
export function netOfRefundRows<T extends AllocationRef & { id: string; paymentId: string; allocatedAmount: Prisma.Decimal | number | string }>(
  own: readonly T[],
  refundRows: readonly AllocationAmountRow[],
): T[] {
  if (refundRows.length === 0) return [...own];
  const key = (r: AllocationRef) => `${r.invoiceType}:${r.invoiceId}`;
  const net = new Map<string, Prisma.Decimal>();
  for (const target of new Set(own.map(key))) {
    const rows = [
      ...own.filter((r) => key(r) === target).map((r) => ({ id: r.id, paymentId: r.paymentId, allocatedAmount: r.allocatedAmount, payment: { sourcePaymentId: null } })),
      ...refundRows.filter((r) => key(r) === target).map((r) => ({ id: '', paymentId: '', allocatedAmount: r.allocatedAmount, payment: { sourcePaymentId: own[0]!.paymentId } })),
    ];
    for (const r of foldRefundRowsIntoSources(rows)) net.set(r.id, new Prisma.Decimal(r.allocatedAmount.toString()));
  }
  return own.flatMap((r) => {
    const amount = net.get(r.id);
    return amount ? [{ ...r, allocatedAmount: amount }] : [];
  });
}

interface FlaggableAccount { id: string }
interface FlaggablePayment {
  account?: FlaggableAccount | null;
  splits?: ReadonlyArray<{ account: FlaggableAccount }>;
}

/**
 * Returns new allocation rows whose payment account and split accounts carry `isCash` (the account
 * id is in `cashAccountIds`, systemAccounts.getCashAccountIds), for the invoice detail's deductions: a split off a cash account is a deduction
 * (commission, discount). The input is not changed.
 */
export function withCashAccountFlags<T extends { payment: FlaggablePayment }>(
  rows: readonly T[],
  cashAccountIds: readonly string[],
): T[] {
  const cash = new Set(cashAccountIds);
  const flag = <A extends FlaggableAccount>(a: A): A & { isCash: boolean } => ({ ...a, isCash: cash.has(a.id) });
  return rows.map((r) => ({
    ...r,
    payment: {
      ...r.payment,
      account: r.payment.account ? flag(r.payment.account) : r.payment.account,
      splits: r.payment.splits?.map((s) => ({ ...s, account: flag(s.account) })),
    },
  }));
}

/**
 * A price revision credit (a VendorDeposit Payment, the only deposit with rows on a purchase invoice,
 * services/purchaseRevisionCredit.ts) has a negative row and a positive row per part released. The
 * invoice detail shows it once, at its net, marked isRevisionCredit so the drawer and the PDF label it
 * a Supplier credit rather than a cash payment. Other rows come back as they are, with the mark false.
 * Returns new objects in the input order (a credit at its first row).
 */
export function foldRevisionCreditRows<T extends InvoiceAllocationRow & { payment: { paymentType?: string | null } }>(
  rows: readonly T[],
): Array<T & { isRevisionCredit: boolean }> {
  const isCredit = (r: T) => r.payment.paymentType === 'VendorDeposit';
  const net = new Map<string, Prisma.Decimal>();
  for (const r of rows.filter(isCredit)) {
    net.set(r.paymentId, (net.get(r.paymentId) ?? new Prisma.Decimal(0)).plus(r.allocatedAmount.toString()));
  }
  const seen = new Set<string>();
  return rows.flatMap((r): Array<T & { isRevisionCredit: boolean }> => {
    if (!isCredit(r)) return [{ ...r, isRevisionCredit: false }];
    if (seen.has(r.paymentId)) return [];
    seen.add(r.paymentId);
    const amount = net.get(r.paymentId)!;
    return amount.isZero() ? [] : [{ ...r, allocatedAmount: amount, isRevisionCredit: true }];
  });
}
