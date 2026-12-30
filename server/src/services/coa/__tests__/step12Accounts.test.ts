import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { SYSTEM_ACCOUNT_ROLES, type SystemAccountRole } from '../../../types/systemAccounts';

const PRISMA_DIR = path.resolve(__dirname, '../../../../prisma');

interface SeedRow { role: string; accountNumber: string; name: string; parentNumber: string; rootType: string; mayCreate: boolean }

async function seedList(): Promise<SeedRow[]> {
  // A variable path: prisma/ is outside the server's rootDir.
  const file = path.join(PRISMA_DIR, 'seedStep12Accounts.ts');
  return ((await import(/* @vite-ignore */ file)) as { STEP12_ACCOUNTS: SeedRow[] }).STEP12_ACCOUNTS;
}

describe('accounts of step 12', () => {
  it('are the same list in the migration and in the seed', async () => {
    const sql = fs.readFileSync(path.join(PRISMA_DIR, 'migrations/20261231100000_s12_accounts_roles/migration.sql'), 'utf8');
    const rows = [...sql.matchAll(/\('([A-Z_]+)',\s*'([\d.]+)',\s*'([^']+)',\s*'([\d.]+)',\s*'([A-Z]+)',\s*(true|false)\)/g)].map((m) => ({
      role: m[1], accountNumber: m[2], name: m[3], parentNumber: m[4], rootType: m[5], mayCreate: m[6] === 'true',
    }));
    expect(rows).toHaveLength(7);
    expect(rows).toEqual(await seedList());
  });

  it('map known roles of the same root type', async () => {
    for (const row of await seedList()) {
      expect(SYSTEM_ACCOUNT_ROLES[row.role as SystemAccountRole]).toMatchObject({ usage: 'posting', expectedRootType: row.rootType });
    }
  });
});
