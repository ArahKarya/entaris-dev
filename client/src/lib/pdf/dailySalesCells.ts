// Sales summary of the daily report PDF (E2-R24, owner default #6): revenue is the DPP of the day's
// invoices less the DPP of the returns dated that day, so it can be negative and keeps its sign; the
// returns are a cell of their own, so the invoice rows (DPP column) less the returns add up to it.
import { pdfNum, pdfRp, type PdfT } from './pdfFormat';

export interface DailySalesSummary {
  count: number;
  totalQty: number;
  totalRevenue: number;
  returnRevenue?: number;
  /** Month-end accrual of the day, beside the revenue; shown only when there is one. */
  accruedRevenue?: number;
  totalNewReceivables: number;
}

/** Rupiah with the sign kept, negative in parentheses (as the other signed PDF figures). */
export const signedRp = (n: number): string => (n < 0 ? `(${pdfRp(-n)})` : pdfRp(n));

export function salesSummaryCells(s: DailySalesSummary, t: PdfT): Array<{ label: string; value: string }> {
  return [
    { label: t('daily.sales.invoiceCount'), value: String(s.count) },
    { label: t('daily.sales.totalQty'), value: `${pdfNum(s.totalQty, 3)} kg` },
    { label: t('daily.sales.returns'), value: pdfRp(s.returnRevenue ?? 0) },
    { label: t('daily.sales.revenue'), value: signedRp(s.totalRevenue) },
    ...(s.accruedRevenue ? [{ label: t('daily.sales.accrued'), value: signedRp(s.accruedRevenue) }] : []),
    { label: t('daily.sales.newReceivables'), value: signedRp(s.totalNewReceivables) },
  ];
}
