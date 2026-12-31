// The row the tax report is made of, shared by the readers of output and input PPN.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf } from '../../utils/businessDate';

export type Db = Prisma.TransactionClient;

export const OUTPUT_VAT_KINDS = ['INVOICE', 'DELIVERY_ACCRUAL', 'DELIVERY_ACCRUAL_BACK', 'FREE_GOODS', 'REST_NOT_CHARGED', 'REST_REOPENED', 'SALES_RETURN'] as const;
export const INPUT_VAT_KINDS = ['PURCHASE_INVOICE', 'PURCHASE_REVISION', 'PURCHASE_RETURN', 'ASSET'] as const;
export type VatEventKind = (typeof OUTPUT_VAT_KINDS)[number] | (typeof INPUT_VAT_KINDS)[number];

/** The page a row leads to (client lib/documentLink.ts). */
export type VatDocumentType = 'SalesInvoice' | 'DeliveryOrder' | 'SalesReturn' | 'PurchaseInvoice' | 'PurchaseReturn' | 'FixedAsset';

export interface VatEvent {
  side: 'output' | 'input';
  kind: VatEventKind;
  /** Business day of the journal, YYYY-MM-DD: its month is the tax period. */
  day: string;
  documentType: VatDocumentType;
  documentId: string;
  number: string;
  party: string | null;
  /** The document the event belongs to: the Invoice or Surat Jalan of a return. */
  sourceNumber: string | null;
  /** The buyer's own return note. */
  buyerNoteNumber: string | null;
  /** Tax base (DPP); null when the document does not store it. */
  base: Decimal | null;
  /** On 2.2.1 or 1.5.3; negative takes back. */
  vat: Decimal;
  /** Input PPN that stayed in the cost of the goods. */
  inCost: Decimal;
  /** Sales without PPN of goods marked as exempt, and as not taxable. */
  exempt: Decimal;
  notTaxable: Decimal;
}

/** Half-open instants of the report's days. */
export interface VatEventRange {
  gte: Date;
  lt: Date;
}

const ZERO = new Decimal(0);
export const dec = (v: { toString(): string } | null | undefined): Decimal => (v === null || v === undefined ? ZERO : new Decimal(v.toString()));
export const sumOf = (values: readonly Decimal[]): Decimal => values.reduce((sum, v) => sum.plus(v), ZERO);

type Given = 'side' | 'kind' | 'documentType' | 'documentId' | 'number' | 'vat';

/** An event with the parts most kinds do not have left at nothing. */
export function vatEvent({ date, ...event }: Pick<VatEvent, Given> & Partial<Omit<VatEvent, 'day'>> & { date: Date }): VatEvent {
  return {
    party: null, sourceNumber: null, buyerNoteNumber: null, base: null, inCost: ZERO, exempt: ZERO, notTaxable: ZERO, ...event, day: businessDayOf(date),
  };
}
