/**
 * The project guarantees as an Excel file: every row matching the filters of the list; with `asOf` the
 * figures of that day and the account that held the remainder (finding 73).
 */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import type { Language } from '../../utils/language';
import { findGuarantees, findGuaranteesAsOf } from '../guarantees/guaranteeRows';
import { parseGuaranteeAsOf } from '../guarantees/guaranteeListAsOf';
import { offsetPages, type ExcelExport, type Pages, type Row } from './excelFile';
import { dateText, exportText, labelOf } from './exportText';

type Found = { ok: false; error: string } | { ok: true; ids: string[] };

function matched<T extends Found>(found: T): Extract<T, { ok: true }> {
  if (!found.ok) throw new BusinessError(found.error);
  return found as Extract<T, { ok: true }>;
}

/** Reads the rows of the ids page by page. */
async function* inPages<T>(ids: readonly string[], load: (ids: readonly string[]) => Promise<T[]>, toRow: (row: T) => Row): Pages<Row> {
  for await (const page of offsetPages(async (skip, take) => ids.slice(skip, skip + take))) yield (await load(page)).map(toRow);
}

export function guaranteeExport(query: Record<string, unknown>, lang: Language): ExcelExport {
  const at = parseGuaranteeAsOf(query);
  if (!at.ok) throw new BusinessError(at.error);
  const { asOf } = at;
  const x = exportText(lang).guarantee;
  const { date } = dateText(lang);

  type Now = Awaited<ReturnType<Extract<Awaited<ReturnType<typeof findGuarantees>>, { ok: true }>['load']>>[number];
  const common = (g: Now, status: string): Row => [
    g.guaranteeNumber, date(g.date), g.party?.name ?? '', labelOf(x.types, g.guaranteeType), g.projectName, g.referenceNo ?? '', date(g.expectedReturnDate),
    Number(g.amount), g.totalReturned, g.totalForfeited, g.outstanding, labelOf(x.statuses, status),
  ];
  async function* rows(tx: Prisma.TransactionClient): Pages<Row> {
    if (asOf === null) {
      const { ids, load } = matched(await findGuarantees(tx, query, new Date()));
      yield* inPages(ids, load, (g) => [...common(g, g.status), g.notes ?? '']);
      return;
    }
    const { ids, load } = matched(await findGuaranteesAsOf(tx, query, asOf));
    yield* inPages(ids, load, (g) => [
      ...common(g, g.statusAsOf), g.guaranteeAccount ? `${g.guaranteeAccount.accountNumber} · ${g.guaranteeAccount.name}` : '—',
      g.comparedToGl ? x.yes : x.no, g.notes ?? '',
    ]);
  }

  const headers = [x.number, x.date, x.party, x.type, x.project, x.reference, x.due, x.amount, x.returned, x.forfeited, x.outstanding, x.status];
  return {
    fileName: 'project-guarantees',
    headers: asOf === null ? [...headers, x.notes] : [...headers, x.account, x.inLedger, x.notes],
    rows,
  };
}
