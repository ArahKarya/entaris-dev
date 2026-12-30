import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = path.resolve(__dirname, '..');
const SERVICES = path.resolve(DIR, '../../services');
const files = readdirSync(DIR).filter((f) => f.endsWith('.ts'));
const codeOf = (file: string): string => readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');

/** A call that writes: by Prisma or SQL in the script itself, or by a service named for it (applyX, captureX, runX). */
const WRITES = [
  /\.(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\(/,
  /\$execute/,
  /\b(INSERT INTO|DELETE FROM|TRUNCATE|UPDATE \w+ SET)\b/,
  /\b(apply|capture|runValueBaseline)[A-Z]\w*\(/,
];
const canWrite = (code: string): boolean => code.includes("'--apply'") || WRITES.some((w) => w.test(code));
/** What looks like a write and is none: a hash, and the statement that makes a transaction read-only. */
const withoutLookalikes = (code: string): string => code
  .replace(/createHash\([^)]*\)\s*\.update\(/g, 'hash(').replaceAll('$executeRaw`SET TRANSACTION READ ONLY`', '');
const throughHelper = (code: string): boolean =>
  (code.includes('repairMain(') && code.includes("from './lib/repairCli'"))
  || (code.includes('withPlainApproval(') && code.includes('takeApprovalFlags(') && code.includes("from './lib/plainApproval'"));

describe('scripts/repair', () => {
  it('finds the scripts', () => expect(files.length).toBeGreaterThan(30));

  it.each(files)('%s writes only with an approval', (file) => {
    const code = withoutLookalikes(codeOf(path.join(DIR, file)));
    if (canWrite(code)) expect(throughHelper(code), `${file} can write, so it must go through lib/repairCli.ts or lib/plainApproval.ts`).toBe(true);
  });

  it.each(files)('%s takes no approver as text', (file) => {
    expect(codeOf(path.join(DIR, file))).not.toMatch(/--approved-by|--approval-ref|--approved-hash/);
  });

  it('no writing script commits outside the approved transaction', () => {
    const commits = files.filter((f) => /\$transaction\([\s\S]{0,200}?(apply|capture)[A-Z]\w*\(/.test(codeOf(path.join(DIR, f))));
    // e1-close-baseline previews with captureYears(no acceptance), e2-opening-balance-audit plans with applyOpeningKeys(write: false); e3-stock-drift rolls its dry run back.
    expect(commits).toEqual(['e1-close-baseline.ts', 'e2-opening-balance-audit.ts', 'e3-stock-drift.ts']);
  });

  it('knows a script that writes on its own', () => {
    expect(canWrite("await prisma.account.updateMany({ data })")).toBe(true);
    expect(canWrite('await prisma.account.findMany({ where })')).toBe(false);
    expect(throughHelper('await prisma.$transaction((tx) => applyX(tx))')).toBe(false);
  });

  it('the services behind the scripts never read the command line for an approver', () => {
    for (const file of ['ledger/openingBalanceAuditArgs.ts', 'ledger/sttCancelLegacyArgs.ts']) expect(codeOf(path.join(SERVICES, file))).not.toContain('--approved-by');
  });
});
