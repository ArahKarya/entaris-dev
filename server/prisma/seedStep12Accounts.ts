import type { AccountType, Prisma, PrismaClient, RootType } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

export interface Step12Account {
  role: string;
  accountNumber: string;
  name: string;
  parentNumber: string;
  rootType: Extract<RootType & AccountType, 'ASSET' | 'LIABILITY' | 'EXPENSE'>;
  /** False: the account is part of the seeded chart, it is only mapped. */
  mayCreate: boolean;
}

/**
 * Accounts and roles of step 12. A literal copy of the VALUES in
 * prisma/migrations/20261231100000_s12_accounts_roles (step12Accounts.test.ts compares the two).
 */
export const STEP12_ACCOUNTS: readonly Step12Account[] = [
  { role: 'UNBILLED_RECEIVABLE', accountNumber: '1.2.6', name: 'Piutang Belum Ditagih', parentNumber: '1.2', rootType: 'ASSET', mayCreate: true },
  { role: 'EMPLOYEE_REIMBURSE_PAYABLE', accountNumber: '2.2.8', name: 'Hutang Reimburse Karyawan', parentNumber: '2.2', rootType: 'LIABILITY', mayCreate: true },
  { role: 'PRODUCTION_VARIANCE', accountNumber: '5.13', name: 'Varians Produksi', parentNumber: '5', rootType: 'EXPENSE', mayCreate: true },
  { role: 'DONATION_EXPENSE', accountNumber: '6.18', name: 'Beban Sumbangan Sosial', parentNumber: '6', rootType: 'EXPENSE', mayCreate: false },
  { role: 'SAMPLE_EXPENSE', accountNumber: '6.42', name: 'Beban Sampel dan Promosi', parentNumber: '6', rootType: 'EXPENSE', mayCreate: true },
  { role: 'REPLACEMENT_EXPENSE', accountNumber: '6.43', name: 'Beban Penggantian Barang Rusak', parentNumber: '6', rootType: 'EXPENSE', mayCreate: true },
  { role: 'INVENTORY_LOSS', accountNumber: '6.44', name: 'Kehilangan Persediaan', parentNumber: '6', rootType: 'EXPENSE', mayCreate: true },
];

/** The wanted number, or the next free one after it under the same parent. */
async function freeNumber(db: Db, { accountNumber, parentNumber }: Step12Account): Promise<string> {
  const siblings = await db.account.findMany({ where: { accountNumber: { startsWith: `${parentNumber}.` } }, select: { accountNumber: true } });
  const taken = new Set(siblings.map((a) => a.accountNumber));
  let suffix = Number(accountNumber.slice(parentNumber.length + 1));
  while (taken.has(`${parentNumber}.${suffix}`)) suffix += 1;
  return `${parentNumber}.${suffix}`;
}

async function accountFor(db: Db, wanted: Step12Account): Promise<{ id: string; accountNumber: string } | null> {
  const { accountNumber, name, rootType, parentNumber, mayCreate } = wanted;
  const parent = await db.account.findFirst({ where: { accountNumber: parentNumber, isGroup: true, rootType }, select: { id: true } });
  if (!parent) return null;
  const existing = await db.account.findFirst({
    where: { accountNumber, name, rootType, isGroup: false, isActive: true }, select: { id: true, accountNumber: true },
  });
  if (existing || !mayCreate) return existing;
  return db.account.create({
    data: { accountNumber: await freeNumber(db, wanted), name, accountType: rootType, rootType, isGroup: false, parentId: parent.id },
    select: { id: true, accountNumber: true },
  });
}

/**
 * Creates and maps the accounts under the same conditions as the migration: only a role without a
 * mapping, never renaming an account that has the number already. Returns "ROLE -> number" per mapping made.
 */
export async function seedStep12Accounts(db: Db): Promise<string[]> {
  const mapped: string[] = [];
  for (const wanted of STEP12_ACCOUNTS) {
    if ((await db.systemAccountMapping.count({ where: { role: wanted.role } })) > 0) continue;
    const account = await accountFor(db, wanted);
    if (!account) continue;
    await db.systemAccountMapping.create({ data: { role: wanted.role, accountId: account.id, sortOrder: 0 } });
    mapped.push(`${wanted.role} -> ${account.accountNumber}`);
  }
  return mapped;
}
