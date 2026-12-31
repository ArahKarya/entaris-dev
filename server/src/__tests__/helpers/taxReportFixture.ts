import { expect } from 'vitest';
import taxRouter from '../../routes/tax';
import { postJournal } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { businessDay } from '../../utils/periodGuard';
import { createCapUser } from './rbacFixture';
import { callRoute, type Tx } from './routeHarness';

/** The tax report through its route, and what the ledger really holds, for the tests of step 12 lane L12. */
export interface ReportRow {
  month: string;
  ppnKeluaran: number;
  ppnMasukan: number;
  ppnDiBiaya: number;
  net: number;
  jurnalManual: { keluaran: number; masukan: number };
  selisihBukuBesar: { keluaran: number; masukan: number };
}
export interface TaxReportBody {
  months: ReportRow[];
  totals: Omit<ReportRow, 'month'>;
  tanpaPpn: { dibebaskan: number; tidakKena: number };
  belumDiakrual: { month: string; notes: number; vat: number; unknown: number }[];
}
export interface DetailRow { side: string; kind: string; day: string; number: string; sourceNumber: string | null; buyerNoteNumber: string | null; base: number | null; vat: number; inCost: number }

async function get(tx: Tx, path: '/report' | '/report/rows', startDate: string, endDate: string) {
  const viewer = await createCapUser(tx, [], { perms: { reports: 'view' } });
  const r = await callRoute(taxRouter, 'get', path, { query: { startDate, endDate }, ...viewer });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}
export const taxReport = (tx: Tx, startDate: string, endDate: string): Promise<TaxReportBody> => get(tx, '/report', startDate, endDate);
export const taxRows = async (tx: Tx, startDate: string, endDate: string) =>
  (await get(tx, '/report/rows', startDate, endDate)) as { rows: DetailRow[]; manualJournals: { side: string; number: string; amount: number }[] };

/** Movement of an account in a month from the raw ledger rows, credit less debit. */
async function creditIn(tx: Tx, accountId: string, month: string): Promise<number> {
  const rows = await tx.accountingLedgerEntry.findMany({ where: { accountId, isCancelled: false }, select: { date: true, debit: true, credit: true } });
  return rows.filter((r) => businessDay(r.date).startsWith(month)).reduce((sum, r) => sum + Number(r.credit) - Number(r.debit), 0);
}

/** Events plus manual journals = ledger, on both accounts, in every month given; months without a movement need no row. */
export async function expectAgrees(tx: Tx, report: TaxReportBody, months: readonly string[], accounts: { output?: string; input?: string }): Promise<void> {
  for (const month of months) {
    const row = report.months.find((m) => m.month === month);
    if (accounts.output) expect((row?.ppnKeluaran ?? 0) + (row?.jurnalManual.keluaran ?? 0), `2.2.1 ${month}`).toBeCloseTo(await creditIn(tx, accounts.output, month), 2);
    if (accounts.input) expect((row?.ppnMasukan ?? 0) + (row?.jurnalManual.masukan ?? 0), `1.5.3 ${month}`).toBeCloseTo(-(await creditIn(tx, accounts.input, month)), 2);
    expect(row?.selisihBukuBesar ?? { keluaran: 0, masukan: 0 }, month).toEqual({ keluaran: 0, masukan: 0 });
  }
}

export const manualJournal = (tx: Tx, userId: string, day: string, debit: string, credit: string, amount: number, over: { sourceType?: 'MANUAL' | 'CASH_BOOK' | 'SYSTEM_DOC' } = {}) =>
  postJournal(tx, {
    date: new Date(day), narration: 'IT jurnal PPN', sourceType: over.sourceType ?? 'MANUAL', createdBy: userId, accountRule: DOCUMENT_RULE, partyRule: 'off',
    lines: [{ accountId: debit, debit: amount, credit: 0 }, { accountId: credit, debit: 0, credit: amount }],
  });
