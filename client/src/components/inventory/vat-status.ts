export const VAT_STATUSES = ['TAXABLE', 'EXEMPT', 'NOT_TAXABLE'] as const;
export type VatStatus = (typeof VAT_STATUSES)[number];

export const isVatStatus = (value: unknown): value is VatStatus => (VAT_STATUSES as readonly unknown[]).includes(value);

/** Filter value of GET /inventory/items for items without a status. */
export const NO_VAT_STATUS = 'empty';
