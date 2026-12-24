// The three risky AIRA features (plan step 13 §2.9) behind the switches of services/airaSwitches.ts.
// A feature ships off. The PR that builds one sets `installed`, names what must be in place first
// (`gaps`) and what a switch-on or switch-off has to empty (`clear`), and adds its rows to
// __tests__/helpers/airaFeatureMatrix.ts. While `installed` is false nobody can switch it on.

import type { Prisma } from '@prisma/client';
import { clearCloudOauthInTx } from '../mcp/oauth/clear';
import { fiscalYearOn } from '../utils/periodGuard';
import { BusinessError } from '../utils/errors';
import { currentHold } from './airaRestoreHold';
import { peekCutoverDate } from './ledger/openingBalance';
import { getPeriodLock } from './periodLock';

export type AiraFeatureKey = 'direct_limits' | 'cloud_oauth' | 'opening_tools';

/** Why a feature cannot be switched on yet; the settings screen has a text for each (aira:mcp.switches.gaps). */
export const FEATURE_GAPS = {
  belum_terpasang: 'fiturnya belum terpasang di versi ini',
  restore_belum_selesai: 'pengamanan sesudah pemulihan backup belum selesai; mulai ulang aplikasi',
  alamat_https: 'alamat publik https belum diisi (PUBLIC_BASE_URL)',
  kunci_rahasia: 'MCP_SECRET_KEY belum diisi',
  tanggal_cut_over: 'belum ada tanggal cut-over saldo awal',
  tahun_buku: 'tahun buku tanggal cut-over tidak terbuka',
  bulan_terkunci: 'bulan tanggal cut-over sudah dikunci',
} as const;
export type FeatureGap = keyof typeof FEATURE_GAPS;

interface AiraFeature {
  installed: boolean;
  gaps?: (db: Prisma.TransactionClient) => Promise<FeatureGap[]>;
  /** Empties what the feature granted (limits, connections). Runs on every switch-on and switch-off, so it starts from nothing. */
  clear?: (tx: Prisma.TransactionClient) => Promise<unknown>;
}

/**
 * The https origin people and clients reach this installation at, from the settings only: a request
 * header can name any host. Null when it is missing, not https, or has a path (Entaris runs at the root).
 */
export function publicOrigin(): string | null {
  const address = process.env.PUBLIC_BASE_URL?.trim() || process.env.APP_BASE_URL?.trim() || '';
  const url = URL.canParse(address) ? new URL(address) : null;
  return url?.protocol === 'https:' && url.href === `${url.origin}/` ? url.origin : null;
}

async function cloudGaps(): Promise<FeatureGap[]> {
  return [
    ...(publicOrigin() ? [] : ['alamat_https' as const]),
    ...(process.env.MCP_SECRET_KEY?.trim() ? [] : ['kunci_rahasia' as const]),
  ];
}

async function openingGaps(db: Prisma.TransactionClient): Promise<FeatureGap[]> {
  const cutover = await peekCutoverDate(db).catch((err: unknown) => {
    if (err instanceof BusinessError) return null; // no open fiscal year to take the date from
    throw err;
  });
  if (!cutover) return ['tanggal_cut_over'];
  const year = await fiscalYearOn(db, new Date(`${cutover.day}T00:00:00.000Z`));
  const { lockDate } = await getPeriodLock(db);
  return [
    ...(year && !year.isClosed ? [] : ['tahun_buku' as const]),
    ...(lockDate !== null && cutover.day <= lockDate ? ['bulan_terkunci' as const] : []),
  ];
}

export const AIRA_FEATURES: Record<AiraFeatureKey, AiraFeature> = {
  direct_limits: { installed: false },
  cloud_oauth: { installed: false, gaps: cloudGaps, clear: clearCloudOauthInTx },
  opening_tools: { installed: false, gaps: openingGaps },
};

export async function featureGaps(db: Prisma.TransactionClient, key: AiraFeatureKey): Promise<FeatureGap[]> {
  const feature = AIRA_FEATURES[key];
  if (!feature.installed) return ['belum_terpasang'];
  if (currentHold()) return ['restore_belum_selesai'];
  return feature.gaps ? feature.gaps(db) : [];
}
