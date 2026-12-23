// Importing a file of fixed assets (E8-R4, plan step 10 §2.4, PR-10.A4d): POST /fixed-assets/import.
// Every row goes through registerFixedAssetsInTx (fixedAssetAcquisition.ts), the same rules as POST
// /fixed-assets, all rows or none. The acquisition source and what belongs to it (the counter account, the
// linked journal, alreadyInGl) hold for the whole file; the figures from before the import (opening
// accumulated depreciation, months left, closed months) belong to each row. A refusal names its row.

import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import {
  acquisitionInputOf, registerFixedAssetsInTx, type AcquisitionRequest, type RegisteredAsset, type RegisterFixedAssetInput,
} from './fixedAssetAcquisition';
import { acquisitionDayOf, type FixedAssetInput } from './fixedAssetCreate';
import type { RowScope } from './fixedAssetOpening';

type Tx = Prisma.TransactionClient;

type RowAcquisition = Pick<AcquisitionRequest, 'closedMonths' | 'openingAccumulated' | 'remainingMonths'>;

/** One asset of the file; the EAM link is made afterwards, on the asset itself. */
export type AssetImportRow = Omit<FixedAssetInput, 'gaAssetId'> & RowAcquisition & { acquisitionDate: string };

export interface AssetImportFile extends Omit<AcquisitionRequest, keyof RowAcquisition | 'depreciationMethod'> {
  assets: readonly AssetImportRow[];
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

/** Registers every row in the caller's transaction, in file order. `now` as in registerFixedAssetInTx. */
export async function importFixedAssetsInTx(
  tx: Tx,
  { assets, ...file }: AssetImportFile,
  actorId: string,
  { now }: { now?: Date } = {},
): Promise<RegisteredAsset[]> {
  const inRow: RowScope = async (index, run) => {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof BusinessError)) throw error;
      throw new BusinessError(`Aset ke-${index + 1} (${assets[index].name}): ${error.message}`, error.code, error.status);
    }
  };
  const inputs: RegisterFixedAssetInput[] = [];
  for (const [index, row] of assets.entries()) {
    inputs.push(await inRow(index, async () => ({
      ...row, acquisitionDay: acquisitionDayOf(row.acquisitionDate), acquisition: acquisitionInputOf({ ...file, ...row }),
    })));
  }
  return registerFixedAssetsInTx(tx, inputs, actorId, { now, inRow });
}
