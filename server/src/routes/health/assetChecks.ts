// Fixed asset checks for /api/health-check (E8-R1, E8-R4, plan step 10 PR-10.A9): the ledger balance of
// each asset and accumulated depreciation account against the asset register today, depreciation journals
// no schedule row points at, and stored accumulated depreciation that differs from its rows. Detection
// only: an asset disposed of without a journal, a doubled journal or an unregistered balance is
// corrected by the accountant.
import { prisma } from '../../lib/prisma';
import { businessToday } from '../../utils/businessDate';
import { assetRegisterAsOf } from '../../services/assets/assetRegisterAsOf';
import {
  countUnconfirmedLegacyAssets, findFixedAssetRegisterDiffs, findOrphanDepreciationJournals,
} from '../../services/assets/fixedAssetRegisterCheck';
import type { CheckResult } from './checks';

export const FIXED_ASSETS_VS_GL_CHECK = 'Fixed Assets vs GL';
export const DEPRECIATION_JOURNALS_CHECK = 'Depreciation Journals';
export const FIXED_ASSET_DRIFT_CHECK = 'Fixed Asset Accumulated Drift';

const DETAIL_LIMIT = 20;

/** Unconfirmed assets are named in the message, not counted as findings: the books may well be right. */
function registerMessage(differences: number, unconfirmed: number): string {
  if (differences > 0) {
    return unconfirmed > 0
      ? `${differences} selisih antara saldo aset tetap atau akumulasi penyusutan di Buku Besar dan register aset; ${unconfirmed} aset lama belum dipastikan`
      : `${differences} selisih antara saldo aset tetap atau akumulasi penyusutan di Buku Besar dan register aset`;
  }
  return unconfirmed > 0
    ? `Saldo aset tetap dan akumulasi penyusutan di Buku Besar sama dengan register aset; ${unconfirmed} aset lama belum dipastikan`
    : 'Saldo aset tetap dan akumulasi penyusutan di Buku Besar sama dengan register aset';
}

export async function checkFixedAssetsVsGl(now: Date = new Date()): Promise<CheckResult> {
  const rows = await findFixedAssetRegisterDiffs(prisma, { asOf: businessToday(now) });
  const unconfirmed = await countUnconfirmedLegacyAssets(prisma);
  return {
    name: FIXED_ASSETS_VS_GL_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: registerMessage(rows.length, unconfirmed),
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
