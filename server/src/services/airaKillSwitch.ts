// The AIRA kill switch (ai_settings.agentic_enabled). Older code read the table without an order and
// created a row wherever it found none, so an installation can hold two: the newest one counts, and a
// change writes every row. A leftover row that is off therefore never stops an AIRA that is in use.
// A backup restore never turns it on again: while one runs, airaRestoreHold.ts knows whether it was off.

import type { AiSetting, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { currentHold, keepAiraOff } from './airaRestoreHold';

const newest = (db: Pick<Prisma.TransactionClient, 'aiSetting'>): Promise<AiSetting | null> =>
  db.aiSetting.findFirst({ orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }] });

/** The setting as it counts. Asked after the row was read: that read may have waited for a restore. */
const asHeld = (row: AiSetting): AiSetting => (currentHold()?.airaOff ? { ...row, agenticEnabled: false } : row);

/** Whether AIRA is on; no row = off. */
export async function isAiraOn(): Promise<boolean> {
  const row = await newest(prisma);
  return !!row && asHeld(row).agenticEnabled;
}

/** Whether somebody turned AIRA off, for a restore. No row: nobody ever did. */
export async function isAiraStopped(db: Pick<Prisma.TransactionClient, 'aiSetting'>): Promise<boolean> {
  return (await newest(db))?.agenticEnabled === false;
}

/** After a restore into which "off" was carried over (services/airaRestore.ts). */
export async function stopAiraInTx(tx: Prisma.TransactionClient): Promise<void> {
  await tx.aiSetting.updateMany({ where: { agenticEnabled: true }, data: { agenticEnabled: false } });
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
  return asHeld((await newest(prisma)) ?? (await withSettingLock(async (tx) => (await newest(tx)) ?? tx.aiSetting.create({ data: {} }))));
}

export async function setAiraOn(agenticEnabled: boolean): Promise<AiSetting> {
  const row = await withSettingLock(async (tx) => {
    await tx.aiSetting.updateMany({ data: { agenticEnabled } });
    return (await newest(tx)) ?? tx.aiSetting.create({ data: { agenticEnabled } });
  });
  keepAiraOff(!agenticEnabled);
  return row;
}
