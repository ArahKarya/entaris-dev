// The totals of an asset import against the balance sheet (step 12, number 35). A file of opening balances is
// stored only when every account it touches agrees to the rupiah:
//   already in the ledger   what the ledger holds on the opening day, less the assets registered already and
//                           the ones disposed of without a journal, equals the file. An asset of the latter that
//                           the ledger never held, or lost by a manual journal, is taken for held until that is
//                           decided (settledDisposals.ts), so the check names them;
//   not yet in the ledger   the control totals the user typed from the accountant's balance sheet equal it.
// There is no way around a difference: the list or the balance sheet is corrected first. Reads only.
//
// The ledger on the opening day = the balance before that day + the opening journals of that day (an opening
// document, or a journal with a line on an equity account, as an imported opening balance sheet has). Other
// journals of the day, such as the depreciation of that month, a purchase or a disposal, are left out on both
// sides. Arrears of closed months and a disposal of a closed year have an equity line as well, but they belong to
// an asset of the register.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
import { accountMovements } from '../ledger/ledgerQueries';
import { isLegacyOpening } from '../ledger/openingBalance';
import { ASSET_CANCELLED, assetNumbersText } from './assetJournalLink';
import { RECOGNITION_SELECT, recognisedOn } from './assetRegisterAsOf';
import type { RegisterFixedAssetInput } from './fixedAssetAcquisition';
import { assetFigures, depreciationAccountsOf } from './fixedAssetCreate';
import { rupiah } from './fixedAssetOpening';
import { FIXED_ASSET_SCRIPT, JOURNALLED_BY_HAND, NOT_IN_LEDGER, settledDisposals } from './settledDisposals';

type Tx = Prisma.TransactionClient;
type Kind = 'COST' | 'ACCUM';

/** Error code (400): the file does not equal the balance sheet on some account. */
export const IMPORT_TOTAL_MISMATCH = 'IMPORT_TOTAL_MISMATCH';
/** Error code (400): the file posts opening journals and an account of it has no control total. */
export const IMPORT_CONTROL_TOTALS_REQUIRED = 'IMPORT_CONTROL_TOTALS_REQUIRED';
/** Error code (400): control totals where nothing uses them, or for an account that is no asset account. */
export const IMPORT_CONTROL_TOTALS_INVALID = 'IMPORT_CONTROL_TOTALS_INVALID';

export interface ControlTotal {
  accountId: string;
  /** Cost, or accumulated depreciation as a positive amount. */
  amount: number;
}

/** One account; accumulated depreciation positive. */
export interface ImportTotalRow {
  accountId: string;
  accountNumber: string;
  name: string;
  kind: Kind;
  /** On the opening day. */
  ledger: number;
  registered: number;
  disposedWithoutJournal: number;
  /** Typed by the user; null when the ledger is compared, or when it is still missing. */
  controlTotal: number | null;
  inFile: number;
  /** What the file is short of; negative when it holds too much. null while the control total is missing. */
  difference: number | null;
}

/** An asset disposed of without a journal that is taken for part of the ledger; nobody decided about it yet. */
export interface OpenDisposal {
  assetId: string;
  assetNumber: string;
  name: string;
  disposedOn: string | null;
  cost: number;
  accumulated: number;
}

export interface ImportTotals {
  /** Every account of the file agrees. */
  matches: boolean;
  /** Accounts the file touches, and those a control total names. */
  accounts: ImportTotalRow[];
  /** Other asset accounts with a balance no asset is registered for. */
  notInFile: ImportTotalRow[];
  /** On the accounts of the file, when it is compared with the ledger. */
  openDisposals: OpenDisposal[];
}

interface Position { ledger: Decimal; registered: Decimal; disposed: Decimal }

const ZERO = new Decimal(0);
/** Plus 0 turns the -0 of a negated empty balance into 0. */
const num = (d: Decimal): number => d.toNumber() + 0;
const text = (d: Prisma.Decimal): string => d.toString();

function sumInto(sums: ReadonlyMap<string, Decimal>, entries: Iterable<readonly [string, Decimal]>): Map<string, Decimal> {
  const out = new Map(sums);
  for (const [id, amount] of entries) out.set(id, (out.get(id) ?? ZERO).plus(amount));
  return out;
}

/** What the file holds per account. */
function fileTotals(inputs: readonly RegisterFixedAssetInput[]): { sums: Map<string, Decimal>; kinds: Map<string, Kind> } {
  const parts = inputs.flatMap((input) => {
    const accumulatedId = depreciationAccountsOf(input)?.accumulatedId;
    const opening = input.acquisition.source === 'OPENING' ? new Decimal(input.acquisition.openingAccumulated).toDecimalPlaces(2) : ZERO;
    return [
      { id: input.assetAccountId, kind: 'COST' as const, amount: assetFigures(input).cost },
      ...(accumulatedId ? [{ id: accumulatedId, kind: 'ACCUM' as const, amount: opening }] : []),
    ];
  });
  return { sums: sumInto(new Map(), parts.map((p) => [p.id, p.amount] as const)), kinds: new Map(parts.map((p) => [p.id, p.kind])) };
}

/** Debit less credit of the opening journals of `day` per account, and the ids of those journals. */
async function openingJournalsOf(tx: Tx, day: string, accountIds: readonly string[]): Promise<{ net: Map<string, Decimal>; ids: Set<string> }> {
  const journals = await tx.journalEntry.findMany({
    where: {
      status: 'Submitted',
      date: { gte: startOfBusinessDay(day), lt: startOfBusinessDay(addDays(day, 1)) },
      items: { some: { accountId: { in: [...accountIds] } } },
      depreciationEntries: { none: {} }, fixedAssetDisposed: { is: null },
    },
    include: { items: { include: { account: { select: { rootType: true } } } } },
  });
  const opening = journals.filter((j) => isLegacyOpening(j) || j.items.some((i) => i.account.rootType === 'EQUITY'));
  const amounts = opening.flatMap((j) => j.items.map((i) => [i.accountId, new Decimal(text(i.debit)).minus(text(i.credit))] as const));
  return { net: sumInto(new Map(), amounts), ids: new Set(opening.map((j) => j.id)) };
}

const ASSET_SELECT = {
  ...RECOGNITION_SELECT,
  id: true, assetNumber: true, name: true, status: true, disposalDate: true, acquisitionCost: true, openingAccumulated: true, assetAccountId: true, accumulatedDepAccountId: true,
  acquisitionJournalEntryId: true, disposalJournalEntry: { select: { date: true, status: true } },
} as const satisfies Prisma.FixedAssetSelect;

type AssetFacts = Prisma.FixedAssetGetPayload<{ select: typeof ASSET_SELECT }>;
const disposalOf = ({ disposalJournalEntry: journal }: AssetFacts) => (journal?.status === 'Cancelled' ? null : journal);

/** Each asset the ledger figure includes, with its cost and accumulated depreciation before `day`. */
async function registeredAssets(tx: Tx, day: string, openingIds: ReadonlySet<string>) {
  const [assets, posted] = await Promise.all([
    tx.fixedAsset.findMany({ where: { status: { not: ASSET_CANCELLED } }, select: ASSET_SELECT }),
    tx.depreciationEntry.groupBy({
      by: ['fixedAssetId'],
      where: { isPosted: true, journalEntry: { status: { not: 'Cancelled' }, date: { lt: startOfBusinessDay(day) } } },
      _sum: { amount: true },
    }),
  ]);
  const settled = await settledDisposals(tx, assets.filter((a) => a.status === 'Disposed' && !disposalOf(a)).map((a) => a.id));
  const charged = new Map(posted.map((p) => [p.fixedAssetId, p._sum.amount?.toString() ?? '0']));
  return assets.flatMap((a) => {
    // The opening day is never before the cut-over date, so a LEGACY asset counts from its acquisition.
    const since = recognisedOn(a, null);
    const hasJournal = a.acquisitionSource !== 'OPENING' && a.acquisitionSource !== 'LEGACY';
    if (since > day || (since === day && hasJournal && !openingIds.has(a.acquisitionJournalEntryId ?? ''))) return [];
    const disposal = disposalOf(a);
    if (a.status === 'Disposed' && disposal && disposal.date < startOfBusinessDay(day)) return [];
    const decided = settled.get(a.id);
    const byHand = decided?.cause === JOURNALLED_BY_HAND ? decided : null;
    if (byHand && (byHand.day < day || openingIds.has(byHand.journalId))) return [];
    const opening = byHand && a.acquisitionSource === 'LEGACY' ? byHand.openingAccumulated : a.openingAsOf && businessDay(a.openingAsOf) <= day ? text(a.openingAccumulated) : '0';
    const { assetNumber, name, assetAccountId, accumulatedDepAccountId } = a;
    return [{
      assetId: a.id, assetNumber, name, assetAccountId, accumulatedDepAccountId,
      disposedOn: a.disposalDate && businessDay(a.disposalDate),
      isDisposedWithoutJournal: a.status === 'Disposed' && !disposal,
      isDecided: decided !== undefined,
      cost: decided?.cause === NOT_IN_LEDGER ? ZERO : new Decimal(text(a.acquisitionCost)),
      accumulated: new Decimal(charged.get(a.id) ?? 0).plus(opening),
    }];
  });
}

type RegisteredAsset = Awaited<ReturnType<typeof registeredAssets>>[number];

/** The ledger and the register of the given accounts on the opening day, and the assets of that register. */
async function positionsOn(tx: Tx, day: string, kinds: ReadonlyMap<string, Kind>): Promise<{ positions: Map<string, Position>; assets: RegisteredAsset[] }> {
  const accountIds = [...kinds.keys()];
  const before = await accountMovements(tx, { end: addDays(day, -1) }, { accountIds });
  const opening = await openingJournalsOf(tx, day, accountIds);
  const assets = await registeredAssets(tx, day, opening.ids);
  const claimed = (isDisposed: boolean): Map<string, Decimal> => sumInto(new Map(), assets
    .filter((a) => a.isDisposedWithoutJournal === isDisposed)
    .flatMap((a) => [[a.assetAccountId, a.cost] as const, ...(a.accumulatedDepAccountId ? [[a.accumulatedDepAccountId, a.accumulated] as const] : [])]));
  const [registered, disposed] = [claimed(false), claimed(true)];
  const positions = new Map(accountIds.map((id): [string, Position] => {
    const movement = before.get(id);
    const debit = new Decimal(movement?.debit.toString() ?? 0).minus(movement?.credit.toString() ?? 0).plus(opening.net.get(id) ?? 0);
    return [id, {
      ledger: kinds.get(id) === 'COST' ? debit : debit.negated(),
      registered: registered.get(id) ?? ZERO,
      disposed: disposed.get(id) ?? ZERO,
    }];
  }));
  return { positions, assets };
}

/** The assets a difference may come from: disposed of without a journal, undecided, on an account of the file. */
const openDisposalsOf = (assets: readonly RegisteredAsset[], isCompared: (accountId: string) => boolean): OpenDisposal[] => assets
  .filter((a) => a.isDisposedWithoutJournal && !a.isDecided && [a.assetAccountId, a.accumulatedDepAccountId].some((id) => id !== null && isCompared(id)))
  .map(({ assetId, assetNumber, name, disposedOn, cost, accumulated }) => ({ assetId, assetNumber, name, disposedOn, cost: num(cost), accumulated: num(accumulated) }))
  .sort((a, b) => a.assetNumber.localeCompare(b.assetNumber, 'en', { numeric: true }));

/** Every account mapped to an asset role now. */
async function mappedAssetAccounts(tx: Tx): Promise<Map<string, Kind>> {
  const mappings = await tx.systemAccountMapping.findMany({
    where: { role: { in: ['FIXED_ASSET', 'ACCUM_DEPRECIATION'] } }, select: { role: true, accountId: true },
  });
  return new Map(mappings.map((m) => [m.accountId, m.role === 'FIXED_ASSET' ? 'COST' : 'ACCUM']));
}

function assertControlTotals(totals: readonly ControlTotal[], kinds: ReadonlyMap<string, Kind>): void {
  const ids = totals.map((t) => t.accountId);
  if (new Set(ids).size === ids.length && ids.every((id) => kinds.has(id))) return;
  throw new BusinessError(
    'Total kontrol diisi satu kali per akun, hanya untuk akun aset tetap dan akun akumulasi penyusutan.', IMPORT_CONTROL_TOTALS_INVALID,
  );
}

/**
 * Compares the file with the ledger of `openingDay` (alreadyInGl), or with the control totals. For an import the
 * caller holds the account rows; a preview reads without them.
 */
export async function compareImportTotals(
  tx: Tx,
  { inputs, openingDay, alreadyInGl, controlTotals }: {
    inputs: readonly RegisterFixedAssetInput[]; openingDay: string; alreadyInGl: boolean; controlTotals: readonly ControlTotal[];
  },
): Promise<ImportTotals> {
  const file = fileTotals(inputs);
  const kinds = new Map([...(await mappedAssetAccounts(tx)), ...file.kinds]);
  assertControlTotals(controlTotals, kinds);
  const control = new Map(controlTotals.map((t) => [t.accountId, new Decimal(t.amount).toDecimalPlaces(2)]));
  const { positions, assets } = await positionsOn(tx, openingDay, kinds);
  const accounts = await tx.account.findMany({ where: { id: { in: [...kinds.keys()] } }, select: { id: true, accountNumber: true, name: true } });

  const rows = accounts
    .map(({ id, ...account }): { row: ImportTotalRow; left: Decimal } => {
      const { ledger, registered, disposed } = positions.get(id)!;
      const left = ledger.minus(registered).minus(disposed);
      const inFile = file.sums.get(id) ?? ZERO;
      const expected = alreadyInGl ? left : control.get(id) ?? null;
      return {
        left,
        row: {
          accountId: id, ...account, kind: kinds.get(id)!, ledger: num(ledger), registered: num(registered), disposedWithoutJournal: num(disposed),
          controlTotal: control.has(id) ? num(control.get(id)!) : null, inFile: num(inFile), difference: expected && num(expected.minus(inFile)),
        },
      };
    })
    .sort((a, b) => a.row.accountNumber.localeCompare(b.row.accountNumber, 'en', { numeric: true }));
  const isCompared = (accountId: string): boolean => file.sums.has(accountId) || control.has(accountId);
  const compared = rows.filter(({ row }) => isCompared(row.accountId)).map(({ row }) => row);
  return {
    matches: compared.every((r) => r.difference === 0),
    accounts: compared,
    notInFile: rows.filter(({ row, left }) => !isCompared(row.accountId) && !left.isZero()).map(({ row }) => row),
    openDisposals: alreadyInGl ? openDisposalsOf(assets, isCompared) : [],
  };
}

const titles = (rows: readonly ImportTotalRow[]): string => rows.map((r) => `${r.accountNumber} ${r.name}`).join(', ');

/** Refuses a file whose totals do not agree, naming every account. */
export function assertImportTotals({ matches, accounts, openDisposals }: ImportTotals): void {
  if (matches) return;
  const missing = accounts.filter((r) => r.difference === null);
  if (missing.length > 0) {
    throw new BusinessError(
      `Isi total kontrol dari neraca akuntan untuk setiap akun di berkas. Belum diisi: ${titles(missing)}.`, IMPORT_CONTROL_TOTALS_REQUIRED,
    );
  }
  const listed = accounts.filter((r) => r.difference !== 0).map((r) => {
    const inFile = new Decimal(r.inFile);
    return `${r.accountNumber} ${r.name} (${[inFile.plus(r.difference!), inFile, new Decimal(r.difference!)].map((d) => `Rp ${rupiah(d)}`).join(' / ')})`;
  });
  const accountsText = listed.join('; ');
  throw new BusinessError(
    openDisposals.length === 0
      ? `Total berkas tidak sama dengan neraca, jadi tidak ada aset yang disimpan. Akun (seharusnya / di berkas / selisih): ${accountsText}. Perbaiki daftar aset atau neracanya dulu.`
      : `Total berkas tidak sama dengan neraca, jadi tidak ada aset yang disimpan. Akun (seharusnya / di berkas / selisih): ${accountsText}. Perbaiki daftar aset atau neracanya dulu. Aset yang sudah dilepas tanpa jurnal ikut dianggap masih di buku besar: ${assetNumbersText(openDisposals)}. Minta operator menyelesaikannya dulu lewat perbaikan register aset (${FIXED_ASSET_SCRIPT}): jurnal susulan, atau keputusan bahwa buku besar tidak memuatnya.`,
    IMPORT_TOTAL_MISMATCH,
  );
}

/** A row that looks like an asset of the register. */
export interface ImportWarning {
  /** 1-based, as in the refusals. */
  row: number;
  assetId: string;
  assetNumber: string;
  /** The registered asset is an old one that still has to be confirmed. */
  isLegacy: boolean;
  message: string;
}

/** Rows with the asset account, cost and acquisition day of a registered asset: probably the same one. */
export async function registeredLookalikes(tx: Tx, inputs: readonly RegisterFixedAssetInput[]): Promise<ImportWarning[]> {
  const keyOf = (accountId: string, cost: Decimal, day: string): string => `${accountId}|${cost.toFixed(2)}|${day}`;
  const assets = await tx.fixedAsset.findMany({
    where: { status: { not: ASSET_CANCELLED }, assetAccountId: { in: [...new Set(inputs.map((i) => i.assetAccountId))] } },
    select: { id: true, assetNumber: true, acquisitionSource: true, status: true, assetAccountId: true, acquisitionCost: true, acquisitionDate: true },
    orderBy: { assetNumber: 'desc' },
  });
  const registered = new Map(assets.map((a) => [keyOf(a.assetAccountId, new Decimal(text(a.acquisitionCost)), businessDay(a.acquisitionDate)), a]));
  return inputs.flatMap((input, index) => {
    const match = registered.get(keyOf(input.assetAccountId, assetFigures(input).cost, input.acquisitionDay));
    if (!match) return [];
    const isLegacy = match.acquisitionSource === 'LEGACY' && match.status === 'Active';
    return [{
      row: index + 1, assetId: match.id, assetNumber: match.assetNumber, isLegacy,
      message: isLegacy
        ? `Aset ke-${index + 1} (${input.name}) mirip aset lama ${match.assetNumber} yang belum dipastikan: akun, harga, dan tanggal perolehannya sama. Keluarkan dari berkas dan pakai "Pastikan aset lama", karena impor akan mendaftarkannya dua kali.`
        : `Aset ke-${index + 1} (${input.name}) mirip ${match.assetNumber} yang sudah terdaftar: akun, harga, dan tanggal perolehannya sama. Pastikan ini aset lain.`,
    }];
  });
}
