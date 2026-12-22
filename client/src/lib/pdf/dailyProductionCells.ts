// Cells of a production run row in the daily report PDF (E6-R13): each line keeps its own quantity
// and unit, as on the web page (pages/reports/daily/trade-sections.tsx), so pcs or karung lines are
// not lost behind the kg columns; a side without a mass-unit line shows a dash instead of "0 kg".
import { pdfNum } from './pdfFormat';

export interface DailyRunLine {
  itemName: string;
  quantity: number;
  unit: string;
  isByProduct?: boolean;
}

const qty = (n: number): string => pdfNum(n, 3);

/** "Gabah (10.000 Kg), Karung (10 Pcs)"; by-products marked with " *". */
export function runLinesText(lines: ReadonlyArray<DailyRunLine>): string {
  return lines.map((l) => `${l.itemName} (${qty(l.quantity)} ${l.unit})${l.isByProduct ? ' *' : ''}`).join(', ');
}

/** The kg column: the server's kg (mass units only), or a dash when the side has no kg. */
export function runKgText(kg: number | null | undefined): string {
  return kg != null && kg > 0 ? `${qty(kg)} kg` : '—';
}
