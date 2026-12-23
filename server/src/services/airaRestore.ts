// What a backup restore must not undo (plan step 13 §2.9, §2.11): an AIRA token revoked since the
// backup stays revoked, a guard that was on stays on, and every feature ends up off. While the restore
// runs, and until this is written into the restored database, services/airaSwitches.ts already answers so.

import fs from 'fs/promises';
import path from 'path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { logger } from '../lib/logger';
import { AIRA_FEATURES } from './airaFeatures';
import { holdSwitchesDuringRestore, restoreAiraSwitchesInTx } from './airaSwitches';

/** The table's own migration (CREATE TABLE IF NOT EXISTS): a backup from before it does not have the table. */
const TABLE_SQL = path.resolve(__dirname, '../../prisma/migrations/20261206600000_aira_switches/migration.sql');
const ATTEMPTS = 3;
const RETRY_MS = 1000;
/** A restore that timed out may still hold its locks for a while. */
const CLEANUP_TIMEOUT_MS = 60_000;

export interface AiraSafeguards {
  /** Writes them into the restored database, then ends the hold. When it throws, the hold stays until the server restarts. */
  apply(): Promise<void>;
  /** Nothing was restored: ends the hold. */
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
const orNone = <T>(rows: Promise<T[]>): Promise<T[]> => rows.catch((err: { code?: string }) => {
  if (err.code === 'P2021') return [];
  throw err;
});

export async function holdAiraSafeguards(databaseUrl?: string): Promise<AiraSafeguards> {
  const { guards, revoked } = await withDatabase(databaseUrl, async (db) => ({
    guards: await orNone(db.airaSwitch.findMany({ where: { kind: 'pengaman', enabled: true } })),
    revoked: await orNone(db.mcpToken.findMany({ where: { revokedAt: { not: null } }, select: { id: true, revokedAt: true } })),
  }));
  const release = holdSwitchesDuringRestore(guards);

  const write = () => withDatabase(databaseUrl, async (db) => {
    const createTable = await fs.readFile(TABLE_SQL, 'utf8');
    await db.$transaction(async (tx) => {
      for (const { id, revokedAt } of revoked) await tx.mcpToken.updateMany({ where: { id, revokedAt: null }, data: { revokedAt } });
      await tx.$executeRawUnsafe(createTable);
      await restoreAiraSwitchesInTx(tx, guards);
    }, { timeout: CLEANUP_TIMEOUT_MS });
    for (const [key, feature] of Object.entries(AIRA_FEATURES)) {
      if (!feature.clear) continue;
      // An old backup may lack the feature's tables. It is off already, and switching it on empties them again.
      await db.$transaction(feature.clear).catch((err: unknown) => logger.warn({ err, key }, 'AIRA: isi fitur tidak bisa dikosongkan sesudah restore'));
    }
  });

  const apply = async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        await write();
        break;
      } catch (err) {
        if (attempt === ATTEMPTS) throw err;
        logger.warn({ err, attempt }, 'AIRA: pengamanan sesudah restore gagal, dicoba lagi');
        await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
      }
    }
    release();
  };
  return { apply, release };
}
