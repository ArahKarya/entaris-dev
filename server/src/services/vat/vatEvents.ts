// What the tax report is made of (rule 7 and C1; plan section 1.4 rule 6): one event per document that puts PPN on
// 2.2.1 or 1.5.3, on the day of its journal. The figures come from the documents, never from the ledger, so that the
// report can be checked against it (services/reports/vatLedgerCheck.ts). Manual journals are no events.
import { inputVatEvents } from './inputVatEvents';
import { outputVatEvents } from './outputVatEvents';
import type { Db, VatEvent, VatEventRange } from './vatEvent';

const hasFigure = (e: VatEvent): boolean => [e.vat, e.inCost, e.exempt, e.notTaxable].some((v) => !v.isZero());

/** Every event of the range, oldest first. */
export async function vatEvents(db: Db, range: VatEventRange): Promise<VatEvent[]> {
  const events = [...(await outputVatEvents(db, range)), ...(await inputVatEvents(db, range))];
  return events.filter(hasFigure).sort((a, b) => a.day.localeCompare(b.day) || b.side.localeCompare(a.side) || a.number.localeCompare(b.number));
}
