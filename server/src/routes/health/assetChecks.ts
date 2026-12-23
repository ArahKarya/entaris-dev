// Fixed asset checks for /api/health-check (E8-R1, E8-R4, plan step 10 PR-10.A9): the ledger balance of
// each asset and accumulated depreciation account against the asset register today, depreciation journals
// no schedule row points at, and stored accumulated depreciation that differs from its rows. Detection
// only: an asset disposed of without a journal, a doubled journal or an unregistered balance is
// corrected by the accountant.
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { businessToday } from '../../utils/businessDate';
import { assetRegisterAsOf, type LegacyDisposedRow } from '../../services/assets/assetRegisterAsOf';
import {
  countUnconfirmedLegacyAssets, findFixedAssetRegisterDiffs, findOrphanDepreciationJournals,
} from '../../services/assets/fixedAssetRegisterCheck';
import type { CheckResult } from './checks';

export const FIXED_ASSETS_VS_GL_CHECK = 'Fixed Assets vs GL';
export const DEPRECIATION_JOURNALS_CHECK = 'Depreciation Journals';
export const FIXED_ASSET_DRIFT_CHECK = 'Fixed Asset Accumulated Drift';

const DETAIL_LIMIT = 20;
/** Assets disposed of without a journal named by number in the message. */
const NAMED_LIMIT = 5;

const rupiah = (amounts: readonly Prisma.Decimal[]): string =>
  `Rp ${amounts.reduce((sum, a) => sum.add(a), new Prisma.Decimal(0)).toNumber().toLocaleString('id-ID')}`;

/**
 * Named in the message, not counted as findings, because the books may well be right: old assets nobody
 * confirmed, and every asset disposed of without a journal. The latter may be journalled by hand, or
 * hidden from the rows by an opposite difference on the same account.
 */
function registerMessage(differences: number, unconfirmed: number, disposed: readonly LegacyDisposedRow[]): string {
  const result = differences > 0
    ? `${differences} selisih antara saldo aset tetap atau akumulasi penyusutan di Buku Besar dan register aset`
    : 'Saldo aset tetap dan akumulasi penyusutan di Buku Besar sama dengan register aset';
  const numbers = [...disposed.slice(0, NAMED_LIMIT).map((r) => r.assetNumber), ...(disposed.length > NAMED_LIMIT ? ['...'] : [])];
  return [
    result,
    ...(unconfirmed > 0 ? [`${unconfirmed} aset lama belum dipastikan`] : []),
    ...(disposed.length > 0
      ? [`${disposed.length} aset lama dilepas tanpa jurnal (harga perolehan ${rupiah(disposed.map((r) => r.cost))}, akumulasi ${rupiah(disposed.map((r) => r.accumulated))}): ${numbers.join(', ')}`]
      : []),
  ].join('; ');
}

export async function checkFixedAssetsVsGl(now: Date = new Date()): Promise<CheckResult> {
  const asOf = businessToday(now);
  const rows = await findFixedAssetRegisterDiffs(prisma, { asOf });
  const { legacyDisposed } = await assetRegisterAsOf(prisma, asOf);
  const unconfirmed = await countUnconfirmedLegacyAssets(prisma);
  return {
    name: FIXED_ASSETS_VS_GL_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: registerMessage(rows.length, unconfirmed, legacyDisposed),
    count: rows.length,
    details: rows.slice(0, DETAIL_LIMIT).map((r) => ({
      account_number: r.accountNumber,
      account_name: r.name,
      gl: r.gl.toNumber(),
      register: r.register.toNumber(),
      difference: r.difference.toNumber(),
      // A code the client translates (auth:healthCheck.note).
      note: r.note ?? null,
    })),
    fixable: false,
  };
}

export async function checkDepreciationJournals(): Promise<CheckResult> {
  const rows = await findOrphanDepreciationJournals(prisma);
  return {
    name: DEPRECIATION_JOURNALS_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: rows.length > 0
      ? `${rows.length} jurnal penyusutan tidak terhubung ke jadwal aset mana pun; bebannya bisa tercatat dobel`
      : 'Semua jurnal penyusutan terhubung ke jadwal asetnya',
    count: rows.length,
    details: rows.slice(0, DETAIL_LIMIT).map((r) => ({
      journal_number: r.entryNumber,
      date: r.day,
      narration: r.narration,
      amount: r.amount.toNumber(),
    })),
    fixable: false,
  };
}

export async function checkFixedAssetDrift(now: Date = new Date()): Promise<CheckResult> {
  const { accumDrift } = await assetRegisterAsOf(prisma, businessToday(now));
  return {
    name: FIXED_ASSET_DRIFT_CHECK,
    status: accumDrift.length > 0 ? 'warning' : 'ok',
    message: accumDrift.length > 0
      ? `${accumDrift.length} aset: akumulasi penyusutan tersimpan berbeda dengan saldo awal ditambah penyusutan yang diposting`
      : 'Akumulasi penyusutan tersimpan semua aset sama dengan saldo awal ditambah penyusutan yang diposting',
    count: accumDrift.length,
    details: accumDrift.slice(0, DETAIL_LIMIT).map((r) => ({
      asset_number: r.assetNumber,
      asset_name: r.name,
      stored: r.stored.toNumber(),
      expected: r.expected.toNumber(),
      difference: r.difference.toNumber(),
    })),
    fixable: false,
  };
}
