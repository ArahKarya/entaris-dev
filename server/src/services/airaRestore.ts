// Carries what airaRestoreHold.ts holds over a backup restore: afterwards every feature is off, a guard
// that was on is on, a token keeps the access it had just before, and an AIRA that was stopped stays
// stopped. When the restored database cannot be written, the hold stays and the next start tries again.

import fs from 'fs/promises';
import path from 'path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../lib/logger';
import { AIRA_FEATURES } from './airaFeatures';
import { isAiraStopped, stopAiraInTx } from './airaKillSwitch';
import { KEPT_TOKEN, currentHold, endHold, keptAccess, mergeKept, resumeHold, startHold, withoutLimits, type AiraKept } from './airaRestoreHold';
import { restoreAiraSwitchesInTx } from './airaSwitches';

/** The table's own migration (CREATE TABLE IF NOT EXISTS): a backup from before it does not have the table. */
const TABLE_SQL = path.resolve(__dirname, '../../prisma/migrations/20261206600000_aira_switches/migration.sql');
/** Next to the backups, in the volume that outlives the container. The download route serves *.sql.gz only. */
const PENDING_FILE = 'aira-restore-pending.json';
const ATTEMPTS = 3;
const RETRY_MS = 1000;
/** A restore that timed out may still hold its locks for a while. */
const CLEANUP_TIMEOUT_MS = 60_000;

export interface AiraSafeguards {
  /** Writes them into the restored database, then ends the hold. When it throws, the hold stays. */
  apply(): Promise<{ airaOff: boolean }>;
  /** Nothing was restored: ends the hold, unless an earlier restore still waits for its clean-up. */
  release(): void;
}

/** A connection of its own: the shared pool keeps statements prepared for the tables the restore replaced. */
async function withDatabase<T>(url: string | undefined, work: (db: PrismaClient) => Promise<T>): Promise<T> {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url ?? process.env.DATABASE_URL, max: 1 }) });
  try {
    return await work(db);
  } finally {
    await db.$disconnect();
  }
}

/** Code or database from before the table: there was nothing to keep. */
const orElse = <T>(value: T, read: Promise<T>): Promise<T> => read.catch((err: { code?: string }) => {
  if (err.code === 'P2021') return value;
  throw err;
});

const readKept = async (db: PrismaClient): Promise<AiraKept> => ({
  guards: await orElse([], db.airaSwitch.findMany({ where: { kind: 'pengaman', enabled: true } })),
  tokens: await orElse([], db.mcpToken.findMany({ select: KEPT_TOKEN })),
  airaOff: await orElse(false, isAiraStopped(db)),
});

/** A backup from before the AIRA tables has nothing to correct in them. */
async function hasColumn(tx: Prisma.TransactionClient, table: string, column: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table} AND column_name = ${column}`;
  return rows.length > 0;
}

const writeKept = (databaseUrl?: string) => withDatabase(databaseUrl, async (db) => {
  const createTable = await fs.readFile(TABLE_SQL, 'utf8');
  await db.$transaction(async (tx) => {
    const kept = currentHold() ?? { guards: [], tokens: [], airaOff: false };
    if (await hasColumn(tx, 'mcp_tokens', 'revoked_at')) {
      // A backup from before the limits: every token is an old one without them until an Admin limits it again.
      const limited = await hasColumn(tx, 'mcp_tokens', 'allowed_user_ids');
      if (!limited && kept.tokens.length > 0) logger.warn('AIRA: backup ini dari sebelum batas token; batasi lagi tokennya di Pengaturan > AIRA (MCP)');
      for (const token of kept.tokens) {
        const access = limited ? keptAccess(token) : withoutLimits(keptAccess(token));
        await tx.mcpToken.updateMany({ where: { id: token.id }, data: access });
      }
    }
    if (kept.airaOff && (await hasColumn(tx, 'ai_settings', 'agentic_enabled'))) await stopAiraInTx(tx);
    await tx.$executeRawUnsafe(createTable);
    await restoreAiraSwitchesInTx(tx, kept.guards);
  }, { timeout: CLEANUP_TIMEOUT_MS });
  for (const [key, feature] of Object.entries(AIRA_FEATURES)) {
    if (!feature.clear) continue;
    // An old backup may lack the feature's tables. It is off already, and switching it on empties them again.
    await db.$transaction(feature.clear).catch((err: unknown) => logger.warn({ err, key }, 'AIRA: isi fitur tidak bisa dikosongkan sesudah restore'));
  }
});

async function finish(databaseUrl?: string): Promise<{ airaOff: boolean }> {
  for (let attempt = 1; ; attempt++) {
    try {
      await writeKept(databaseUrl);
      break;
    } catch (err) {
      if (attempt === ATTEMPTS) throw err;
      logger.warn({ err, attempt }, 'AIRA: pengamanan sesudah restore gagal, dicoba lagi');
      await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
    }
  }
  const airaOff = currentHold()?.airaOff ?? false;
  endHold();
  return { airaOff };
}

/** Call before psql starts; one restore at a time (services/backupService.ts). `dir` is the backup folder. */
export async function holdAiraSafeguards(dir: string, databaseUrl?: string): Promise<AiraSafeguards> {
  const now = await withDatabase(databaseUrl, readKept);
  const unfinished = currentHold();
  startHold(mergeKept(unfinished, now), path.join(dir, PENDING_FILE));
  return { apply: () => finish(databaseUrl), release: () => { if (!unfinished) endHold(); } };
}

/**
 * At startup, before the first request: what an unfinished restore held counts again at once (nothing is
 * awaited before that), then its clean-up runs. When it fails again, the hold stays for the next start.
 */
export async function resumeAiraSafeguards(dir: string): Promise<void> {
  if (!resumeHold(path.join(dir, PENDING_FILE))) return;
  await finish();
  logger.warn('AIRA: pengamanan dari restore sebelumnya sudah tersimpan');
}
