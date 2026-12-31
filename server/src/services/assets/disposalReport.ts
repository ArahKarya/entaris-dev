// Gain and loss of asset disposals over a period (owner answer 32). The period is that of the disposal
// JOURNAL, and every amount comes from its lines, so the net of the list is what the disposals did to the
// gain/loss account in the same period of the profit and loss. The reconciliation below the list compares
// the two for the whole company and names each other journal on that account.
//
// A sale whose money was booked before the disposal journal (a catch-up: a price, but no proceeds account) has
// the price in its journal as what it takes from the old income account, so the gain is the rest plus the price.
//
// A disposal whose difference went to another account (retained earnings for a closed year, a role mapped
// elsewhere at the time) is listed apart and is in no total. An asset disposed of without an active journal
// has no gain or loss in the books: listed apart too, by its disposal date.
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import type { Language } from '../../utils/language';
import { businessDay } from '../../utils/periodGuard';
import type { ExcelExport, Row } from '../exports/excelFile';
import { accountMovements, documentNetsSql, rangeBounds, type LedgerFilter } from '../ledger/ledgerQueries';
import { mappedAccount } from '../systemAccounts';
import type { DisposalKind } from './fixedAssetDisposal';

type Tx = Prisma.TransactionClient;

export interface DisposalReportFilter {
  /** Business days, both included. */
  start: string;
  end: string;
  category?: string;
  kind?: DisposalKind;
}

const ZERO = new Prisma.Decimal(0);
const dateOf = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const sumBy = <T>(rows: readonly T[], pick: (row: T) => Prisma.Decimal): Prisma.Decimal => rows.reduce((sum, r) => sum.plus(pick(r)), ZERO);

/** The same value with every amount as a number, for JSON and Excel. */
type Plain<T> = T extends Prisma.Decimal ? number : T extends readonly (infer U)[] ? Plain<U>[] : T extends object ? { [K in keyof T]: Plain<T[K]> } : T;
function plain<T>(value: T): Plain<T> {
  if (Prisma.Decimal.isDecimal(value)) return (value as unknown as Prisma.Decimal).toNumber() as Plain<T>;
  if (Array.isArray(value)) return value.map(plain) as Plain<T>;
  if (value === null || typeof value !== 'object') return value as Plain<T>;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, plain(v)])) as Plain<T>;
}

const ASSET_SELECT = {
  id: true, assetNumber: true, name: true, category: true, disposalKind: true, disposalDate: true, disposalAmount: true, disposalProof: true,
  acquisitionCost: true, accumulatedDepreciation: true, assetAccountId: true, accumulatedDepAccountId: true, proceedsAccountId: true,
  buyerParty: { select: { name: true } },
} satisfies Prisma.FixedAssetSelect;
const JOURNAL_SELECT = {
  id: true, entryNumber: true, date: true, items: { select: { accountId: true, debit: true, credit: true } },
} satisfies Prisma.JournalEntrySelect;

const SELECT = { ...ASSET_SELECT, disposalJournalEntry: { select: JOURNAL_SELECT } } satisfies Prisma.FixedAssetSelect;
type AssetRow = Prisma.FixedAssetGetPayload<{ select: typeof SELECT }>;

/**
 * What the disposal journal says about one asset. Its other lines are the difference, less the price when the
 * money was booked before: DR income 40 (net), or DR income 50 / CR gain 10, for a book value of 40 sold for 50.
 */
function figuresOf(asset: AssetRow, journal: NonNullable<AssetRow['disposalJournalEntry']>, gainLossAccountId: string) {
  const onAsset = journal.items.filter((l) => l.accountId === asset.assetAccountId);
  const onContra = journal.items.filter((l) => l.accountId === asset.accumulatedDepAccountId);
  const rest = journal.items.filter((l) => ![asset.assetAccountId, asset.accumulatedDepAccountId, asset.proceedsAccountId].includes(l.accountId));
  const cost = sumBy(onAsset, (l) => l.credit.minus(l.debit));
  const accumulated = sumBy(onContra, (l) => l.debit.minus(l.credit));
  const proceeds = asset.disposalAmount ?? ZERO;
  const gainLoss = sumBy(rest, (l) => l.credit.minus(l.debit)).plus(asset.proceedsAccountId ? ZERO : proceeds);
  return {
    cost,
    accumulated,
    bookValue: cost.minus(accumulated),
    proceeds,
    gainLoss,
    elsewhere: !gainLoss.isZero() && !rest.some((l) => l.accountId === gainLossAccountId),
  };
}

function rowOf(asset: AssetRow, journal: NonNullable<AssetRow['disposalJournalEntry']>, gainLossAccountId: string) {
  return {
    assetId: asset.id,
    assetNumber: asset.assetNumber,
    name: asset.name,
    category: asset.category,
    kind: asset.disposalKind,
    disposalDate: asset.disposalDate ? businessDay(asset.disposalDate) : null,
    journalDate: businessDayOf(journal.date),
    journalEntryId: journal.id,
    entryNumber: journal.entryNumber,
    buyerName: asset.buyerParty?.name ?? null,
    disposalProof: asset.disposalProof,
    ...figuresOf(asset, journal, gainLossAccountId),
  };
}
type DecimalRow = ReturnType<typeof rowOf>;

function totalsOf(rows: readonly DecimalRow[]) {
  const gains = rows.filter((r) => r.gainLoss.greaterThan(0));
  const losses = rows.filter((r) => r.gainLoss.lessThan(0));
  return {
    count: rows.length,
    cost: sumBy(rows, (r) => r.cost),
    accumulated: sumBy(rows, (r) => r.accumulated),
    bookValue: sumBy(rows, (r) => r.bookValue),
    proceeds: sumBy(rows, (r) => r.proceeds),
    gain: sumBy(gains, (r) => r.gainLoss),
    /** Positive. */
    loss: ZERO.minus(sumBy(losses, (r) => r.gainLoss)),
    net: sumBy(rows, (r) => r.gainLoss),
  };
}

/**
 * What else moved the gain/loss account in the period, credit positive: the other journals, and what a disposal
 * journal holds there beyond its own gain or loss (a price booked on this account before and given back).
 */
async function otherEntries(tx: Tx, range: { start: string; end: string }, scope: LedgerFilter, counted: ReadonlyMap<string, Prisma.Decimal>) {
  const nets = await tx.$queryRaw<Array<{ reference_type: string; reference_id: string; net: Prisma.Decimal }>>(documentNetsSql(rangeBounds(range), scope));
  const others = nets
    .map((n) => ({ ...n, amount: n.net.negated().minus(counted.get(n.reference_id) ?? ZERO) }))
    .filter((n) => !n.amount.isZero());
  const journals = await tx.journalEntry.findMany({
    where: { id: { in: others.map((n) => n.reference_id) } }, select: { id: true, entryNumber: true, date: true, narration: true },
  });
  const byId = new Map(journals.map((j) => [j.id, j]));
  return others.map((n) => {
    const journal = byId.get(n.reference_id);
    return {
      journalEntryId: journal?.id ?? null,
      entryNumber: journal?.entryNumber ?? null,
      date: journal ? businessDayOf(journal.date) : null,
      narration: journal?.narration ?? null,
      amount: n.amount,
    };
  }).sort((a, b) => `${a.date} ${a.entryNumber}`.localeCompare(`${b.date} ${b.entryNumber}`));
}

/** The report; run it in one snapshot (REPEATABLE READ), it reads the list and the ledger apart. */
export async function disposalReport(tx: Tx, { start, end, category, kind }: DisposalReportFilter) {
  const account = await mappedAccount(tx, 'ASSET_DISPOSAL_GAIN_LOSS');
  const shown = (a: { category: string; disposalKind: string | null }) => (!category || a.category === category) && (!kind || a.disposalKind === kind);
  const assets = await tx.fixedAsset.findMany({
    where: { status: 'Disposed', disposalJournalEntry: { is: { status: { not: 'Cancelled' }, date: rangeBounds({ start, end }) } } },
    select: SELECT,
  });
  const booked = assets
    .flatMap((a) => (a.disposalJournalEntry ? [{ asset: a, row: rowOf(a, a.disposalJournalEntry, account.id) }] : []))
    .sort((a, b) => `${a.row.journalDate} ${a.row.assetNumber}`.localeCompare(`${b.row.journalDate} ${b.row.assetNumber}`));
  const rows = booked.filter((b) => shown(b.asset) && !b.row.elsewhere).map((b) => b.row);
  const elsewhere = booked.filter((b) => shown(b.asset) && b.row.elsewhere).map((b) => b.row);
  const unjournaled = await tx.fixedAsset.findMany({
    where: {
      status: 'Disposed', disposalDate: { gte: dateOf(start), lte: dateOf(end) },
      OR: [{ disposalJournalEntryId: null }, { disposalJournalEntry: { is: { status: 'Cancelled' } } }],
    },
    select: ASSET_SELECT,
    orderBy: [{ disposalDate: 'asc' }, { assetNumber: 'asc' }],
  });

  const scope: LedgerFilter = { accountIds: [account.id], excludeSourceTypes: ['FY_CLOSE'] };
  const moved = (await accountMovements(tx, { start, end }, scope)).get(account.id);
  const movement = moved ? moved.credit.minus(moved.debit) : ZERO;
  const onAccount = booked.filter((b) => !b.row.elsewhere);
  const disposalsNet = sumBy(onAccount, (b) => b.row.gainLoss);
  return plain({
    startDate: start,
    endDate: end,
    account: { id: account.id, accountNumber: account.accountNumber, name: account.name },
    rows,
    totals: totalsOf(rows),
    elsewhere,
    unjournaled: unjournaled.filter(shown).map((a) => ({
      assetId: a.id, assetNumber: a.assetNumber, name: a.name, category: a.category, kind: a.disposalKind,
      disposalDate: a.disposalDate ? businessDay(a.disposalDate) : null, cost: a.acquisitionCost,
      accumulated: a.accumulatedDepreciation, bookValue: a.acquisitionCost.minus(a.accumulatedDepreciation), proceeds: a.disposalAmount ?? ZERO,
    })),
    /** Always of the whole company, whatever the category and kind asked for. */
    reconciliation: {
      movement,
      disposalsNet,
      difference: movement.minus(disposalsNet),
      otherEntries: await otherEntries(tx, { start, end }, scope, new Map(onAccount.map((b) => [b.row.journalEntryId, b.row.gainLoss]))),
    },
  });
}
export type DisposalReport = Awaited<ReturnType<typeof disposalReport>>;
type DisposalReportRow = DisposalReport['rows'][number];

const EXPORT_TEXT = {
  id: {
    headers: [
      'Tanggal Jurnal', 'Tanggal Pelepasan', 'Nomor Aset', 'Nama Aset', 'Kategori', 'Jenis', 'Harga Perolehan', 'Akumulasi Penyusutan', 'Nilai Buku',
      'Nilai Jual', 'Laba (Rugi)', 'Pembeli', 'Bukti', 'Nomor Jurnal', 'Keterangan',
    ],
    kinds: { SALE: 'Dijual', SCRAP: 'Dibuang', LOST: 'Hilang' },
    total: 'TOTAL', elsewhere: 'Selisih tidak di akun laba rugi pelepasan', unjournaled: 'Belum dijurnal', other: 'Bukan dari pelepasan aset',
    movement: 'Mutasi akun',
  },
  en: {
    headers: [
      'Journal Date', 'Disposal Date', 'Asset Number', 'Asset Name', 'Category', 'Kind', 'Acquisition Cost', 'Accumulated Depreciation', 'Book Value',
      'Selling Price', 'Gain (Loss)', 'Buyer', 'Proof', 'Journal Number', 'Note',
    ],
    kinds: { SALE: 'Sold', SCRAP: 'Scrapped', LOST: 'Lost' },
    total: 'TOTAL', elsewhere: 'Difference not on the disposal gain and loss account', unjournaled: 'Not journalled', other: 'Not from an asset disposal',
    movement: 'Movement of account',
  },
} as const;

/** The report as Excel rows: the list, its total, the two lists apart, then the reconciliation. */
export function disposalExportRows(report: DisposalReport, lang: Language): Row[] {
  const text = EXPORT_TEXT[lang];
  const kindText = (kind: string | null): string => (kind ? text.kinds[kind as DisposalKind] ?? kind : '');
  const show = (day: string | null): string => (day ? day.split('-').reverse().join('/') : '');
  const booked = (r: DisposalReportRow, note: string): Row => [
    show(r.journalDate), show(r.disposalDate), r.assetNumber, r.name, r.category, kindText(r.kind), r.cost, r.accumulated,
    r.bookValue, r.proceeds, r.gainLoss, r.buyerName ?? '', r.disposalProof ?? '', r.entryNumber, note,
  ];
  const { totals, account, reconciliation } = report;
  return [
    ...report.rows.map((r) => booked(r, '')),
    ['', '', '', text.total, '', '', totals.cost, totals.accumulated, totals.bookValue, totals.proceeds, totals.net, '', '', '', ''],
    ...report.elsewhere.map((r) => booked(r, text.elsewhere)),
    ...report.unjournaled.map((r): Row => [
      '', show(r.disposalDate), r.assetNumber, r.name, r.category, kindText(r.kind), r.cost, r.accumulated,
      r.bookValue, r.proceeds, '', '', '', '', text.unjournaled,
    ]),
    ...reconciliation.otherEntries.map((e): Row => [
      show(e.date), '', '', e.narration ?? '', '', '', '', '', '', '', e.amount, '', '', e.entryNumber ?? '', text.other,
    ]),
    ['', '', '', `${text.movement} ${account.accountNumber} ${account.name}`, '', '', '', '', '', '', reconciliation.movement, '', '', '', ''],
  ];
}

export function disposalReportExport(filter: DisposalReportFilter, lang: Language): ExcelExport {
  return {
    fileName: `asset-disposals-${filter.start}-${filter.end}`,
    headers: EXPORT_TEXT[lang].headers,
    rows: async function* rows(tx) {
      yield disposalExportRows(await disposalReport(tx, filter), lang);
    },
  };
}
