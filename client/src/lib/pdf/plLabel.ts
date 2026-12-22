/** Profit and loss line labels in the PDF, in the printing language (lib/profitLossStatement.ts rows). */
import type { PlLabels } from '../profitLossStatement';
import { pdfT, type PdfT } from './pdfFormat';

export function plPdfLabels(t: PdfT = pdfT()): PlLabels {
  return {
    line: (key) => t(`report.profitLoss.lines.${key}`),
    sectionTotal: (section) => t('report.profitLoss.sectionTotal', { section }),
    empty: t('report.profitLoss.emptySection'),
    groupDirect: t('report.profitLoss.groupDirect'),
  };
}
