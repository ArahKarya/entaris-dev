// "AIRA Otomatis", the account of agents on a schedule with nobody in the chat (plan step 13, open
// question #12). A user row like any other, so rights, audit trail and history work for it, but: nobody
// logs in as it, only a token of kind jadwal acts as it (mcp/tokenLimits.ts), and it is never on level
// Langsung nor a super-admin. It is made with the first schedule token, not by a migration.

import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { BusinessError } from '../utils/errors';

export const SERVICE_ACCOUNT_NAME = 'AIRA Otomatis';
const USERNAME = 'aira-otomatis';
/** What it starts with; an Admin may choose another role that is not a super-admin. */
const FIRST_ROLE = 'Accountant';
export const SERVICE_ACCOUNT_AUDIT_ACTION = 'SERVICE_ACCOUNT_CREATED';

/** Something only a person has or does was asked of the service account. */
export const SERVICE_ACCOUNT_FIXED = 'SERVICE_ACCOUNT_FIXED';

type Db = Pick<Prisma.TransactionClient, 'user' | 'role'>;

/** Filter for lists of people: who is told, picked or counted as staff. */
export const PEOPLE_ONLY = { isServiceAccount: false } satisfies Prisma.UserWhereInput;

/** The id of the account, made now if there is none. First schedules made at once share it. */
export async function ensureServiceAccount(createdBy: string): Promise<string> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aira_service_account'))`;
    const existing = await tx.user.findFirst({ where: { isServiceAccount: true }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    if (existing) return existing.id;
    if (await tx.user.findUnique({ where: { username: USERNAME }, select: { id: true } })) {
      throw new BusinessError(`Username "${USERNAME}" dipakai pengguna lain, padahal dibutuhkan akun layanan ${SERVICE_ACCOUNT_NAME}. Ganti dulu username pengguna itu.`);
    }
    const account = await tx.user.create({
      data: {
        // Not a bcrypt hash, so no password matches; the login refuses the account as well.
        username: USERNAME, fullName: SERVICE_ACCOUNT_NAME, email: `${USERNAME}@entaris.invalid`, passwordHash: '!',
        role: FIRST_ROLE, isServiceAccount: true, airaEnabled: true, airaTier: 'standard', airaJabatan: 'Akun layanan untuk jadwal',
      },
      select: { id: true },
    });
    await tx.auditLog.create({
      data: { userId: createdBy, action: SERVICE_ACCOUNT_AUDIT_ACTION, entityType: 'users', entityId: account.id, newValues: { username: USERNAME, role: FIRST_ROLE, airaTier: 'standard' } },
    });
    return account.id;
  });
}

const fixed = (message: string, status: 400 | 403 = 400) => new BusinessError(message, SERVICE_ACCOUNT_FIXED, status);

export async function isServiceAccount(id: string, db: Pick<Db, 'user'> = prisma): Promise<boolean> {
  return !!(await db.user.findUnique({ where: { id }, select: { isServiceAccount: true } }))?.isServiceAccount;
}

/** Refuses an edit that would give the account a password, level Langsung or the rights of an Admin. */
export async function assertServiceAccountEdit(id: string, edit: { password?: string; airaTier?: string; role?: string }): Promise<void> {
  if (!(await isServiceAccount(id))) return;
  if (edit.password) throw fixed('Akun layanan tidak bisa login, jadi tidak punya password.');
  if (edit.airaTier === 'direct') throw fixed('Akun layanan paling tinggi di level Standar: tidak ada orang yang melihat hasilnya sebelum tercatat.');
  if (edit.role && (await prisma.role.findUnique({ where: { key: edit.role }, select: { isSuperAdmin: true } }))?.isSuperAdmin) {
    throw fixed('Akun layanan tidak boleh berperan Admin. Pilih peran lain.');
  }
}

/** Its messages would go to whoever links the chat, who could then decide requests as it. */
export async function assertPersonForTelegram(id: string): Promise<void> {
  if (await isServiceAccount(id)) throw fixed('Akun layanan tidak bisa ditautkan ke Telegram.');
}

/**
 * What nobody does with their own payment request (SELF_APPROVAL_ERROR in paymentRequestRules), the
 * account does with none: the rules compare the actor with the requester, who may be whoever made the schedule.
 */
export async function assertPersonDecidesMoney(id: string, db: Pick<Db, 'user'>): Promise<void> {
  if (await isServiceAccount(id, db)) {
    throw fixed('Akun layanan tidak bisa memutus, membayar, atau mengatur akun Pengajuan Pembayaran: itu harus dilakukan orang.', 403);
  }
}

/** A payment request is settled and answered for by its requester, and must not be approved by whoever made the schedule. */
export async function assertPersonRequestsMoney(id: string, db: Pick<Db, 'user'>): Promise<void> {
  if (await isServiceAccount(id, db)) {
    throw fixed('Akun layanan tidak bisa mengajukan pembayaran: Pengajuan Pembayaran harus atas nama orang yang mempertanggungjawabkannya.', 403);
  }
}
