import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { logger } from '../../lib/logger';
import { discardWaitingEvents } from './eventOutbox';

/**
 * Right after a backup restore. Uses a connection of its own: the shared pool keeps statements prepared
 * for the tables the restore replaced. Never throws: the restore is in, and a repeated event only makes
 * the engine read a request again.
 */
export async function discardRestoredEvents(databaseUrl?: string): Promise<void> {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl ?? process.env.DATABASE_URL, max: 1 }) });
  try {
    const discarded = await discardWaitingEvents(db);
    if (discarded > 0) logger.info({ discarded }, 'AIRA events of the restored backup discarded');
  } catch (err) {
    // P2021: a backup from before the table.
    if ((err as { code?: string }).code !== 'P2021') logger.error({ err }, 'AIRA events of the restored backup not discarded');
  } finally {
    await db.$disconnect();
  }
}
