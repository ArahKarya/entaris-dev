// The AIRA kill switch (ai_settings.agentic_enabled). Older code read the table without an order and
// created a row wherever it found none, so an installation can hold two: the newest one counts, and a
// change writes every row. A leftover row that is off therefore never stops an AIRA that is in use.

import type { AiSetting, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';

const newest = (db: Pick<Prisma.TransactionClient, 'aiSetting'>): Promise<AiSetting | null> =>
  db.aiSetting.findFirst({ orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }] });

/** Whether AIRA is on; no row = off. */
export async function isAiraOn(): Promise<boolean> {
  return !!(await newest(prisma))?.agenticEnabled;
}

/** Requests that find the table empty take turns, so only one creates the row. */
function withSettingLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ai_settings'))`;
    return work(tx);
  });
}

/** The current setting for the settings screen; creates the row (off) on first use. */
export async function airaSetting(): Promise<AiSetting> {
  return (await newest(prisma)) ?? withSettingLock(async (tx) => (await newest(tx)) ?? tx.aiSetting.create({ data: {} }));
}

export function setAiraOn(agenticEnabled: boolean): Promise<AiSetting> {
  return withSettingLock(async (tx) => {
    await tx.aiSetting.updateMany({ data: { agenticEnabled } });
    return (await newest(tx)) ?? tx.aiSetting.create({ data: { agenticEnabled } });
  });
}
