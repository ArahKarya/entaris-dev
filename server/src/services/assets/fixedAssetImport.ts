// Importing a file of fixed assets (E8-R4, plan step 10 §2.4, PR-10.A4d): POST /fixed-assets/import.
// Every row goes through registerFixedAssetsInTx (fixedAssetAcquisition.ts), the same rules as POST
// /fixed-assets, all rows or none. The acquisition source and what belongs to it (the counter account, the
// linked journal, alreadyInGl) hold for the whole file; the figures from before the import (opening
// accumulated depreciation, months left, closed months) belong to each row. A refusal names its row.
// A file of opening balances is stored only when its totals equal the balance sheet (fixedAssetImportCheck.ts);
// POST /fixed-assets/import/check makes the same checks and stores nothing.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import {
  acquisitionInputOf, previewFixedAssetsInTx, registerFixedAssetsInTx, type AcquisitionRequest, type RegisteredAsset, type RegisterFixedAssetInput, type RegistrationTotals,
} from './fixedAssetAcquisition';
import type { AssetPurchaseInput } from './assetPurchaseVat';
import { acquisitionDayOf, type FixedAssetInput } from './fixedAssetCreate';
import {
  assertImportTotals, compareImportTotals, IMPORT_CONTROL_TOTALS_INVALID, registeredLookalikes, type ControlTotal, type ImportTotals, type ImportWarning,
} from './fixedAssetImportCheck';
import { rupiah, type RowScope } from './fixedAssetOpening';

type Tx = Prisma.TransactionClient;

type RowAcquisition = Pick<AcquisitionRequest, 'closedMonths' | 'openingAccumulated' | 'remainingMonths'>;

/** One asset of the file; the EAM link is made afterwards, on the asset itself. */
export type AssetImportRow = Omit<FixedAssetInput, 'gaAssetId'> & RowAcquisition & AssetPurchaseInput & {
  acquisitionDate: string;
  /** Book value in the list, only compared. */
  bookValue?: number | null;
};

/** Error code (400): the months left cannot be told from the accumulated depreciation. */
export const IMPORT_REMAINING_MONTHS_REQUIRED = 'IMPORT_REMAINING_MONTHS_REQUIRED';
/** Error code (400): the book value of a row is not its cost less its accumulated depreciation. */
export const IMPORT_BOOK_VALUE_MISMATCH = 'IMPORT_BOOK_VALUE_MISMATCH';

export interface AssetImportFile extends Omit<AcquisitionRequest, keyof RowAcquisition | 'depreciationMethod'> {
  assets: readonly AssetImportRow[];
  controlTotals?: readonly ControlTotal[];
}

/** Message of a request body issue under `assets[n]`: the row, its asset and the field; others as they are. */
export function importIssueMessage(issue: { path: readonly PropertyKey[]; message: string }, body: unknown): string {
  const [list, index, field] = issue.path;
  if (list !== 'assets' || typeof index !== 'number') return issue.message;
  const row = (body as { assets: ReadonlyArray<{ name?: unknown } | null> }).assets[index];
  const name = typeof row?.name === 'string' && row.name.trim() !== '' ? row.name : '-';
  return field === undefined
    ? `Aset ke-${index + 1} (${name}): ${issue.message}`
    : `Aset ke-${index + 1} (${name}) kolom ${String(field)}: ${issue.message}`;
}

/**
 * Months left of an asset taken over with `openingAccumulated`: its life less the months already charged,
 * when the accumulated depreciation is a whole number of monthly amounts. The old books may have rounded each
 * month to a rupiah, hence the tolerance; half a month or more is never guessed. null = cannot be told. The
 * rule the old books used for the first month does not matter.
 */
export function remainingMonthsOf(
  row: Pick<AssetImportRow, 'acquisitionCost' | 'salvageValue' | 'usefulLifeMonths'>, openingAccumulated: number,
): number | null {
  const life = row.usefulLifeMonths ?? 0;
  const depreciable = new Decimal(row.acquisitionCost).minus(row.salvageValue);
  const left = depreciable.minus(openingAccumulated);
  if (left.lessThanOrEqualTo(0)) return 0;
  if (life < 1) return null;
  const monthly = depreciable.div(life);
  const charged = new Decimal(openingAccumulated).div(monthly).round();
  const rest = new Decimal(openingAccumulated).minus(charged.times(monthly)).abs();
  const isWhole = rest.lessThanOrEqualTo(charged) && rest.lessThan(monthly.div(2));
  const months = life - charged.toNumber();
  return isWhole && months >= 1 ? months : null;
}

/** The row with its months left; refuses a row whose figures contradict each other. */
function openingRow(row: AssetImportRow): AssetImportRow {
  const accumulated = row.openingAccumulated ?? 0;
  if (row.bookValue !== undefined && row.bookValue !== null) {
    const expected = new Decimal(row.acquisitionCost).minus(accumulated);
    if (!expected.equals(row.bookValue)) {
      throw new BusinessError(
        `Nilai buku Rp ${rupiah(new Decimal(row.bookValue))} tidak sama dengan harga perolehan dikurangi akumulasi penyusutan, Rp ${rupiah(expected)}.`,
        IMPORT_BOOK_VALUE_MISMATCH,
      );
    }
  }
  if (row.depreciationMethod === 'none' || typeof row.openingAccumulated !== 'number' || typeof row.remainingMonths === 'number') return row;
  const remainingMonths = remainingMonthsOf(row, accumulated);
  if (remainingMonths === null) {
    throw new BusinessError(
      'Sisa umur tidak bisa dihitung, karena akumulasi penyusutannya bukan kelipatan penyusutan per bulan. Isi kolom remaining_months (remainingMonths).',
      IMPORT_REMAINING_MONTHS_REQUIRED,
    );
  }
  return { ...row, remainingMonths };
}

interface ImportInputs {
  inputs: RegisterFixedAssetInput[];
  inRow: RowScope;
}

async function importInputs({ assets, ...file }: AssetImportFile): Promise<ImportInputs> {
  const inRow: RowScope = async (index, run) => {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof BusinessError)) throw error;
      throw new BusinessError(`Aset ke-${index + 1} (${assets[index].name}): ${error.message}`, error.code, error.status);
    }
  };
  const isOpening = file.acquisitionSource === 'OPENING';
  if ((file.controlTotals ?? []).length > 0 && (!isOpening || file.alreadyInGl)) {
    throw new BusinessError(
      'Total kontrol hanya untuk saldo awal yang belum ada di buku besar. Berkas lain dicocokkan dengan buku besar atau jurnalnya sendiri.',
      IMPORT_CONTROL_TOTALS_INVALID,
    );
  }
  const inputs: RegisterFixedAssetInput[] = [];
  for (const [index, given] of assets.entries()) {
    inputs.push(await inRow(index, async () => {
      const { bookValue: _checked, ...row } = isOpening ? openingRow(given) : given;
      return { ...row, acquisitionDay: acquisitionDayOf(row.acquisitionDate), acquisition: acquisitionInputOf({ ...file, ...row }) };
    }));
  }
  return { inputs, inRow };
}

/** The totals of a file of opening balances; null for a file whose assets have their own journals. */
function totalsOf(tx: Tx, file: AssetImportFile, { inputs, openingDay }: RegistrationTotals): Promise<ImportTotals> | null {
  return openingDay === null
    ? null
    : compareImportTotals(tx, { inputs, openingDay, alreadyInGl: file.alreadyInGl ?? false, controlTotals: file.controlTotals ?? [] });
}

/** Registers every row in the caller's transaction, in file order. `now` as in registerFixedAssetInTx. */
export async function importFixedAssetsInTx(
  tx: Tx, file: AssetImportFile, actorId: string, { now }: { now?: Date } = {},
): Promise<RegisteredAsset[]> {
  const { inputs, inRow } = await importInputs(file);
  return registerFixedAssetsInTx(tx, inputs, actorId, {
    now,
    inRow,
    beforeClaims: async (ctx) => {
      const totals = await totalsOf(tx, file, ctx);
      if (totals) assertImportTotals(totals);
    },
  });
}

export interface ImportCheck {
  /** The import would be stored as it stands. */
  ready: boolean;
  count: number;
  /** null for a file whose assets have their own journals. */
  openingDay: string | null;
  accounts: ImportTotals['accounts'];
  notInFile: ImportTotals['notInFile'];
  openDisposals: ImportTotals['openDisposals'];
  /** Rows whose months left were worked out from the accumulated depreciation. */
  derivedMonths: Array<{ row: number; name: string; remainingMonths: number }>;
  warnings: ImportWarning[];
}

/** What importFixedAssetsInTx would do with the file; stores nothing and refuses what the import refuses, except a difference in the totals. */
export async function checkFixedAssetImport(tx: Tx, file: AssetImportFile, { now }: { now?: Date } = {}): Promise<ImportCheck> {
  const { inputs, inRow } = await importInputs(file);
  let compared: { totals: ImportTotals | null; openingDay: string | null } = { totals: null, openingDay: null };
  const planned = await previewFixedAssetsInTx(tx, inputs, {
    now,
    inRow,
    compareTotals: async (ctx) => {
      compared = { totals: await totalsOf(tx, file, ctx), openingDay: ctx.openingDay };
      return compared.totals?.matches ?? true;
    },
  });
  const { totals, openingDay } = compared;
  return {
    ready: totals?.matches ?? true,
    count: inputs.length,
    openingDay,
    accounts: totals?.accounts ?? [],
    notInFile: totals?.notInFile ?? [],
    openDisposals: totals?.openDisposals ?? [],
    derivedMonths: inputs.flatMap((input, i) => (input.acquisition.source === 'OPENING' && input.acquisition.remainingMonths && typeof file.assets[i].remainingMonths !== 'number'
      ? [{ row: i + 1, name: input.name, remainingMonths: input.acquisition.remainingMonths }]
      : [])),
    warnings: await registeredLookalikes(tx, planned),
  };
}
