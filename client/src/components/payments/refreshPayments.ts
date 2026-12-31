import type { QueryClient } from '@tanstack/react-query';

/** What a payment, a decision about an overpayment, or the cancel of one changes on other screens. */
const CHANGED_BY_PAYMENT = [
  'payments', 'sales-invoices', 'purchase-invoices', 'sales-invoice-detail', 'purchase-invoice-detail', 'open-invoices', 'parties',
  'customer-deposits', 'vendor-deposits', 'dashboard-metrics', 'coa',
] as const;

export function refreshPayments(queryClient: QueryClient): void {
  for (const key of CHANGED_BY_PAYMENT) void queryClient.invalidateQueries({ queryKey: [key] });
}
