// Report reader guard (plan step 9 §2.1/§2.2, E2-R17..R24). Report figures come from the active
// ledger rows through the one query module services/ledger/ledgerQueries.ts, never from the stored
// accounts.balance and never from a report's own ledger aggregate. Scanned with the TypeScript AST
// in the report routes and services (REPORT_FILES); counted per file:
//   - accountingLedgerEntry.groupBy / aggregate / findMany (a report aggregating ledger rows itself);
//   - SQL text that reads FROM / JOIN accounting_ledger_entries;
//   - the stored balance: `balance: true` in a select / _sum, or `.balance` read off a variable named
//     like an account (acc, account, arAcc: a full account row read without select).
// ALLOWLIST is the code when the guard was added. Step-9 PRs move each report onto ledgerQueries and
// lower its entry in the same PR; it may only SHRINK (the stale check fails when a count drops).
// Target: empty, balanceSheet.ts included (moved in PR-9.G3).
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

const SRC = join(__dirname, '..');
const REPORT_DIRS = ['routes/reports', 'services/reports'];
const REPORT_SINGLES = ['routes/reports.ts', 'routes/dashboard.ts', 'routes/reconciliation.ts'];
const ALE_METHODS = new Set(['groupBy', 'aggregate', 'findMany']);

type Counts = Record<string, number>;

const ALLOWLIST: Record<string, Counts> = {
  'routes/dashboard.ts': { 'accountingLedgerEntry.aggregate': 2, 'accountingLedgerEntry.groupBy': 1, 'sql:accounting_ledger_entries': 2, 'stored balance': 11 },
  'routes/reconciliation.ts': { 'accountingLedgerEntry.findMany': 1, 'stored balance': 4 },
  'routes/reports.ts': { 'accountingLedgerEntry.findMany': 4, 'accountingLedgerEntry.groupBy': 3 },
  'routes/reports/operational.ts': { 'stored balance': 1 },
  'services/reports/balanceSheet.ts': { 'accountingLedgerEntry.aggregate': 3, 'accountingLedgerEntry.groupBy': 1 },
};

function reportFiles(): string[] {
  const inDir = (dir: string): string[] => readdirSync(join(SRC, dir), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.test.ts'))
    .map((e) => join(SRC, dir, e.name));
  return [
    ...REPORT_SINGLES.map((f) => join(SRC, f)).filter((f) => existsSync(f)),
    ...REPORT_DIRS.filter((d) => existsSync(join(SRC, d))).flatMap(inDir),
  ];
}

export function countReaders(fileName: string, text: string): Counts {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const counts: Counts = {};
  const bump = (key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const target = n.expression.expression;
      const method = n.expression.name.text;
      if (ALE_METHODS.has(method) && ts.isPropertyAccessExpression(target) && target.name.text === 'accountingLedgerEntry') {
        bump(`accountingLedgerEntry.${method}`);
      }
    }
    if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isStringLiteral(n)) {
      if (/\b(FROM|JOIN)\s+"?accounting_ledger_entries\b/i.test(n.getText(sf))) bump('sql:accounting_ledger_entries');
    }
    if (ts.isPropertyAssignment(n) && n.name.getText(sf) === 'balance' && n.initializer.kind === ts.SyntaxKind.TrueKeyword) {
      bump('stored balance');
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === 'balance' && ts.isIdentifier(n.expression) && /acc/i.test(n.expression.text)) {
      bump('stored balance');
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return counts;
}

function scan(): Record<string, Counts> {
  const found: Record<string, Counts> = {};
  for (const file of reportFiles()) {
    const counts = countReaders(file, readFileSync(file, 'utf8'));
    if (Object.keys(counts).length) found[relative(SRC, file).split(sep).join('/')] = counts;
  }
  return found;
}

describe('report readers go through ledgerQueries', () => {
  it('detects each reader shape and ignores the rest', () => {
    const counts = countReaders('x.ts', `
      await prisma.accountingLedgerEntry.groupBy({ by: ['accountId'] });
      await tx.accountingLedgerEntry.aggregate({ _sum: { debit: true } });
      await db.accountingLedgerEntry.findMany({ where: {} });
      await db.accountingLedgerEntry.findFirst({ where: {} });
      await prisma.$queryRaw\`SELECT SUM(debit) FROM accounting_ledger_entries ale\`;
      await prisma.account.aggregate({ _sum: { balance: true } });
      await prisma.account.findMany({ select: { id: true, balance: true } });
      const b = account.balance;
      const c = cashAccountRecords.reduce((sum, acc) => sum + Number(acc.balance), 0);
      const n = node.balance;
      const s = await accountBalancesAsOf(db, day);
    `);
    expect(counts).toEqual({
      'accountingLedgerEntry.groupBy': 1,
      'accountingLedgerEntry.aggregate': 1,
      'accountingLedgerEntry.findMany': 1,
      'sql:accounting_ledger_entries': 1,
      'stored balance': 4,
    });
  });

  it('has no report reader outside the allowlist (use services/ledger/ledgerQueries.ts)', () => {
    const offenders: string[] = [];
    for (const [file, counts] of Object.entries(scan())) {
      for (const [key, n] of Object.entries(counts)) {
        const allowed = ALLOWLIST[file]?.[key] ?? 0;
        if (n > allowed) offenders.push(`${file}: ${key} x${n} (allowed ${allowed})`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the allowlist tight: lower an entry when a reader moves to ledgerQueries', () => {
    const found = scan();
    const stale: string[] = [];
    for (const [file, counts] of Object.entries(ALLOWLIST)) {
      for (const [key, allowed] of Object.entries(counts)) {
        const n = found[file]?.[key] ?? 0;
        if (n < allowed) stale.push(`${file}: ${key} x${n} (allowlist ${allowed})`);
      }
    }
    expect(stale).toEqual([]);
  });
});
