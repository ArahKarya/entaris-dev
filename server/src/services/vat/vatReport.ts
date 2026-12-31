// The tax report: PPN per tax period from the events, the manual journals beside it, and the check with the ledger.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDayOf } from '../../utils/businessDate';
import { vatAccounts, vatLedgerMonths, vatManualJournals, type VatAccount, type VatLedgerMonth, type VatSide } from '../reports/vatLedgerCheck';
import { pendingDeliveryVat } from './pendingDeliveryVat';
import { loadVatSettings } from './regime';
import { sumOf, type VatEvent, type VatEventRange } from './vatEvent';
import { vatEvents } from './vatEvents';

type Tx = Prisma.TransactionClient;

export interface ReportDays {
  startDay: string;
  endDay: string;
  range: VatEventRange;
}

interface Figures {
  output: Decimal;
  input: Decimal;
  inCost: Decimal;
  manualOutput: Decimal;
  manualInput: Decimal;
  ledgerOutput: Decimal;
  ledgerInput: Decimal;
}

const cents = (v: Decimal): number => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

function figuresOf(events: readonly VatEvent[], output: readonly VatLedgerMonth[], input: readonly VatLedgerMonth[]): Figures {
  const vatOf = (side: VatSide) => sumOf(events.filter((e) => e.side === side).map((e) => e.vat));
  const ledger = (months: readonly VatLedgerMonth[], field: 'manual' | 'total') => sumOf(months.map((m) => new Decimal(m[field].toString())));
  return {
    output: vatOf('output'), input: vatOf('input'), inCost: sumOf(events.map((e) => e.inCost)),
    manualOutput: ledger(output, 'manual'), manualInput: ledger(input, 'manual'), ledgerOutput: ledger(output, 'total'), ledgerInput: ledger(input, 'total'),
  };
}

/** Report plus manual journals less ledger; 0 when nothing is missing. */
const differenceOf = (side: VatSide, f: Figures): Decimal =>
  (side === 'output' ? f.output.plus(f.manualOutput).minus(f.ledgerOutput) : f.input.plus(f.manualInput).minus(f.ledgerInput));

const rowOf = (f: Figures) => ({
  ppnKeluaran: cents(f.output), ppnMasukan: cents(f.input), ppnDiBiaya: cents(f.inCost),
  // PPh is not calculated yet: null, never 0, which would read as "nothing to deposit".
  pph: null,
  net: cents(f.output.minus(f.input)),
  jurnalManual: { keluaran: cents(f.manualOutput), masukan: cents(f.manualInput) },
  selisihBukuBesar: { keluaran: cents(differenceOf('output', f)), masukan: cents(differenceOf('input', f)) },
});

const checkOf = (side: VatSide, accounts: readonly VatAccount[], f: Figures) => ({
  accounts: accounts.map(({ accountNumber, name }) => ({ accountNumber, name })),
  report: cents(f[side]), manual: cents(side === 'output' ? f.manualOutput : f.manualInput),
  gl: cents(side === 'output' ? f.ledgerOutput : f.ledgerInput), difference: cents(differenceOf(side, f)),
});

/** The figures of every month with events or PPN journals in the range, and of the range as a whole. */
async function monthFigures(tx: Tx, { startDay, range }: Pick<ReportDays, 'startDay' | 'range'>) {
  const [events, output, input] = [await vatEvents(tx, range), await vatAccounts(tx, 'output'), await vatAccounts(tx, 'input')];
  const firstMonth = startDay.slice(0, 7);
  const [ledgerOutput, ledgerInput] = [
    await vatLedgerMonths(tx, 'output', output.all, range, firstMonth), await vatLedgerMonths(tx, 'input', input.all, range, firstMonth),
  ];
  const months = [...new Set([...events.map((e) => e.day.slice(0, 7)), ...ledgerOutput.map((m) => m.month), ...ledgerInput.map((m) => m.month)])].sort();
  const ofMonth = <T extends { month: string }>(rows: readonly T[], month: string) => rows.filter((r) => r.month === month);
  return {
    events, output, input, total: figuresOf(events, ledgerOutput, ledgerInput),
    months: months.map((month) => ({
      month, figures: figuresOf(events.filter((e) => e.day.startsWith(month)), ofMonth(ledgerOutput, month), ofMonth(ledgerInput, month)),
    })),
  };
}

export async function vatReport(tx: Tx, { startDay, endDay, range }: ReportDays) {
  const { events, output, input, total, months } = await monthFigures(tx, { startDay, range });
  return {
    taxStatus: (await loadVatSettings(tx)).taxStatus,
    months: months.map(({ month, figures }) => ({ month, ...rowOf(figures) })),
    totals: rowOf(total),
    /** Sales without PPN, by why they have none. */
    tanpaPpn: { dibebaskan: cents(sumOf(events.map((e) => e.exempt))), tidakKena: cents(sumOf(events.map((e) => e.notTaxable))) },
    belumDiakrual: (await pendingDeliveryVat(tx, { startDay, endDay })).map((p) => ({ ...p, vat: cents(p.vat) })),
    glCheck: { output: checkOf('output', output.mapped, total), input: checkOf('input', input.mapped, total) },
  };
}

export interface VatLedgerDifference {
  month: string;
  side: VatSide;
  /** The account numbers the role is mapped to now. */
  accounts: string[];
  /** Report plus manual journals less ledger. */
  difference: Decimal;
}

/** The months and sides where the report and its manual journals are not the ledger; the month-end warning. */
export async function vatLedgerDifferences(tx: Tx, days: Pick<ReportDays, 'startDay' | 'range'>): Promise<VatLedgerDifference[]> {
  const { output, input, months } = await monthFigures(tx, days);
  const mapped = { output: output.mapped, input: input.mapped };
  return months.flatMap(({ month, figures }) => (['output', 'input'] as const)
    .map((side) => ({ month, side, accounts: mapped[side].map((a) => a.accountNumber), difference: differenceOf(side, figures).toDecimalPlaces(2, Decimal.ROUND_HALF_UP) }))
    .filter((d) => !d.difference.isZero()));
}

/** The documents behind the figures, and the manual journals, for the days given. */
export async function vatReportRows(tx: Tx, range: VatEventRange) {
  const events = (await vatEvents(tx, range)).map(({ base, vat, inCost, exempt, notTaxable, ...event }) => ({
    ...event, base: base && cents(base), vat: cents(vat), inCost: cents(inCost), exempt: cents(exempt), notTaxable: cents(notTaxable),
  }));
  const manual = async (side: VatSide) => (await vatManualJournals(tx, side, (await vatAccounts(tx, side)).all, range)).map((j) => ({
    side, id: j.id, day: businessDayOf(j.date), number: j.number, narration: j.narration, amount: cents(new Decimal(j.amount.toString())),
  }));
  return { rows: events, manualJournals: [...(await manual('output')), ...(await manual('input'))] };
}
