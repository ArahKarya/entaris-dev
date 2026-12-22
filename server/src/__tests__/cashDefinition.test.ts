// Source guard (E2-R19, plan step 9 §2.1): one cash definition. An account is cash or bank when it is
// mapped to the CASH role, matched by id (systemAccounts.getCashAccountIds / isCashAccountId /
// cashAccountIdsSql). In routes/ and services/ (not services/audit/, whose scripts report the accounts
// the old prefix rule let through) the source must not:
//   - call the removed number-based helpers (isCashAccount, getCashAccountNumbers, cashAccountMatcher);
//   - hold a literal of the cash group number 1.1 ('1.1', '1.1.', '1.1%', a 1.1 LIKE in SQL);
//   - compare an account number by prefix against the CASH role in SQL (LIKE / left() next to 'CASH');
//   - call startsWith( in a statement about cash.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

const SRC = join(__dirname, '..');
const SCANNED = ['routes', 'services'];
const EXEMPT_DIRS = [join('services', 'audit')];
// The report attribute seed pattern (E2-R22, open question #1) names the 1.1 group as the default of a
// presentation attribute (cash flow category CASH); it never decides whether an account is cash. Only
// the 1.1 literal check is lifted there.
const GROUP_LITERAL_EXEMPT = [join('services', 'coa', 'reportAttributes.ts')];
const REMOVED_HELPERS = /\b(isCashAccount|getCashAccountNumbers|cashAccountMatcher)\b/;
// The literal '1.1' / '1.1.' / '1.1%', or a quoted '1.1… inside SQL text (not 1.1.6 in a message).
const CASH_GROUP_LITERAL = /^1\.1\.?%?$|'1\.1[.%']/;
const SQL_PREFIX_MATCH = /\bLIKE\b|\bleft\s*\(/i;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && !EXEMPT_DIRS.includes(relative(SRC, full))) out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** The literal text of a string or template (its quasis joined), else null. */
function literalText(n: ts.Node): string | null {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (ts.isTemplateExpression(n)) return [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join(' ');
  return null;
}

function enclosingStatement(n: ts.Node): ts.Node {
  let cur: ts.Node = n;
  while (cur.parent && !ts.isSourceFile(cur.parent) && !ts.isBlock(cur.parent)) cur = cur.parent;
  return cur;
}

/** Cash definitions other than the CASH role by id in one source text, as `line: reason`. */
function cashDefinitionViolations(fileName: string, text: string, groupLiteralAllowed = false): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (n: ts.Node, reason: string) => found.push(`${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${reason}`);
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && REMOVED_HELPERS.test(n.text)) report(n, `removed helper ${n.text}`);
    const literal = literalText(n);
    if (literal !== null) {
      if (!groupLiteralAllowed && CASH_GROUP_LITERAL.test(literal)) report(n, 'cash group number 1.1 literal');
      if (/'CASH'/.test(literal) && SQL_PREFIX_MATCH.test(literal)) report(n, 'SQL prefix match against the CASH role');
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'startsWith'
      && /cash/i.test(enclosingStatement(n).getText(sf))) {
      report(n, 'startsWith in a cash statement');
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe('one cash definition (E2-R19)', () => {
  it('finds the old prefix rules', () => {
    const old = [
      "const cashPayments = paymentsData.filter((p) => cashPrefixes.some((prefix) => (p.account?.accountNumber ?? '').startsWith(prefix)));",
      "if (acc.accountType !== 'ASSET' || !(isCashMapped || acc.accountNumber.startsWith('1.1'))) throw new Error('x');",
      "const CASH_ACCOUNT_PREFIX = '1.1%';",
      "const sql = Prisma.sql`SELECT 1 FROM system_account_mappings m JOIN accounts ca ON ca.id = m.account_id WHERE m.role = 'CASH' AND a.\"accountNumber\" LIKE ca.\"accountNumber\" || '%'`;",
      "const ok = await systemAccounts.isCashAccount(account.accountNumber);",
      "const where = { account: { accountNumber: { startsWith: '1.1' }, isGroup: false } };",
    ];
    for (const line of old) expect(cashDefinitionViolations('old.ts', line), line).not.toEqual([]);
  });

  it('accepts the CASH role by id', () => {
    const current = [
      'if (!(await systemAccounts.isCashAccountId(account.id, tx))) throw cashAccountNotMappedError(account);',
      'const notCash = Prisma.sql`ps.account_id NOT IN ${systemAccounts.cashAccountIdsSql()}`;',
      "const kept = (reason ?? '').split('; ').filter((part) => !part.startsWith(PREFIX));",
      "const name = '1.10 Uang Jaminan';",
      "const hint = 'Gunakan angka bertitik, mis. 1.1.6.';",
    ];
    for (const line of current) expect(cashDefinitionViolations('new.ts', line), line).toEqual([]);
  });

  it('routes/ and services/ define cash only by the CASH role id', () => {
    const offenders = SCANNED.flatMap((dir) => sourceFiles(join(SRC, dir)))
      .flatMap((file) => cashDefinitionViolations(file, readFileSync(file, 'utf8'), GROUP_LITERAL_EXEMPT.includes(relative(SRC, file)))
        .map((v) => `${relative(SRC, file).split(sep).join('/')}:${v}`));
    expect(offenders).toEqual([]);
  }, 30_000); // parses every routes/ and services/ file; slower than the 5 s default on a busy machine
});
