/** Amount per invoice id; 0 or absent = not chosen. */
export type OffsetAllocationMap = Readonly<Record<string, number>>;

export interface OffsetAllocation {
  invoiceId: string;
  amount: number;
}

/** FIFO over the open invoices (server default) or the invoices the user picks. */
export type OffsetMode = 'fifo' | 'choose';

export function toAllocations(map: OffsetAllocationMap): OffsetAllocation[] {
  return Object.entries(map)
    .filter(([, amount]) => amount > 0)
    .map(([invoiceId, amount]) => ({ invoiceId, amount: Number(amount.toFixed(2)) }));
}

export function allocationTotal(map: OffsetAllocationMap): number {
  return Number(Object.values(map).reduce((sum, a) => sum + (a > 0 ? a : 0), 0).toFixed(2));
}
