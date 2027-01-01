/** The price typed on a Surat Jalan line without a Sales Order (server: services/deliveryPrices.ts). Empty text = not set. */
export interface NotePrice {
  price: string;
  discount: string;
  taxPct: string;
}

export const NO_PRICE: NotePrice = { price: '', discount: '', taxPct: '' };

type Stored = string | number | null | undefined;
const text = (value: Stored): string => (value === null || value === undefined ? '' : String(Number(value)));
const numberOrNull = (value: string): number | null => (value.trim() === '' ? null : Number(value));

export const priceFromLine = (line: { price?: Stored; priceDiscount?: Stored; priceTaxPct?: Stored }): NotePrice => ({
  price: text(line.price), discount: text(line.priceDiscount), taxPct: text(line.priceTaxPct),
});

/** A discount or rate without a price means nothing and is not sent. */
export function priceValues(input: NotePrice): { price: number | null; discountPct: number | null; taxPct: number | null } {
  const price = numberOrNull(input.price);
  return { price, discountPct: price === null ? null : numberOrNull(input.discount), taxPct: price === null ? null : numberOrNull(input.taxPct) };
}

/** A rate typed on a line, as a number (0 when empty), for the VAT column rule of sales-vat.ts showsVat. */
export const typedTaxPct = (input: NotePrice | undefined): { taxPct: number } => ({ taxPct: Number(input?.taxPct) || 0 });
