// Source guard (E7-R14, plan step 8 §2.7): payment_allocations keeps cancelled rows (is_cancelled),
// so every reader must filter them out. Checks the source text with the TypeScript AST:
//   - tx.paymentAllocation.findMany / findFirst / findUnique / count / groupBy / aggregate whose
//     `where` does not name isCancelled;
//   - `allocations` read through the Payment relation inside an include / select without a `where`
//     that names isCancelled (`allocations: true` included);
//   - SQL text (a template or string) that reads FROM / JOIN payment_allocations without is_cancelled.
// A reader that wants the history on purpose names isCancelled in its where all the same.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

const SRC = join(__dirname, '..');
const READ_METHODS = new Set(['findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'count', 'groupBy', 'aggregate']);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'node_modules' && entry.name !== 'generated') out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const propName = (p: ts.ObjectLiteralElementLike, sf: ts.SourceFile): string | null =>
  p.name ? p.name.getText(sf).replace(/['"]/g, '') : null;

/** The `where` of an object literal argument, as text; null when there is none or it is not a literal. */
function whereText(arg: ts.Expression | undefined, sf: ts.SourceFile): string | null {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return null;
  const where = arg.properties.find((p) => propName(p, sf) === 'where');
  return where ? where.getText(sf) : null;
}

/** Unfiltered readers in one source text, as `line: snippet`. */
function unfilteredReaders(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (n: ts.Node) => {
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    found.push(`${line}: ${n.getText(sf).split('\n')[0]!.trim().slice(0, 100)}`);
  };
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      const target = n.expression.expression;
      if (READ_METHODS.has(method) && ts.isPropertyAccessExpression(target) && target.name.text === 'paymentAllocation') {
        if (!/\bisCancelled\b/.test(whereText(n.arguments[0], sf) ?? '')) report(n);
      }
    }
    if (ts.isPropertyAssignment(n) && propName(n, sf) === 'allocations') {
      const holder = n.parent.parent;
      if (ts.isPropertyAssignment(holder) && ['include', 'select'].includes(propName(holder, sf) ?? '')) {
        if (!/\bisCancelled\b/.test(whereText(n.initializer, sf) ?? '')) report(n);
      }
    }
    const sql = ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isStringLiteral(n) ? n.getText(sf) : null;
    if (sql && /\b(FROM|JOIN)\s+"?payment_allocations\b/i.test(sql) && !/\bis_cancelled\b/.test(sql)) report(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe('payment allocation readers filter cancelled rows', () => {
  it('finds no unfiltered reader in the server source', () => {
    const offenders = sourceFiles(SRC).flatMap((file) =>
      unfilteredReaders(file, readFileSync(file, 'utf8')).map((hit) => `${relative(SRC, file).split(sep).join('/')}:${hit}`));
    expect(offenders).toEqual([]);
  }, 30_000);

  it('catches each unfiltered shape and accepts the filtered ones', () => {
    const bad = `
      await tx.paymentAllocation.findMany({ where: { invoiceId } });
      await tx.paymentAllocation.count();
      await tx.payment.findUnique({ where: { id }, include: { allocations: true } });
      await tx.payment.findMany({ select: { allocations: { where: { invoiceType: 'SalesInvoice' } } } });
      await tx.$queryRaw\`SELECT 1 FROM payment_allocations pa WHERE pa.invoice_id = \${id}\`;
    `;
    expect(unfilteredReaders('bad.ts', bad)).toHaveLength(5);
    const good = `
      await tx.paymentAllocation.findMany({ where: { invoiceId, isCancelled: false } });
      await tx.paymentAllocation.aggregate({ where: { invoiceId, isCancelled: false }, _sum: { allocatedAmount: true } });
      await tx.payment.findUnique({ where: { id }, include: { allocations: { where: { isCancelled: false } } } });
      await tx.$queryRaw\`SELECT 1 FROM payment_allocations pa WHERE pa.is_cancelled = false\`;
      const DATA_TABLES = ['payment_allocations'];
      await tx.paymentAllocation.create({ data: { paymentId } });
    `;
    expect(unfilteredReaders('good.ts', good)).toEqual([]);
  });
});
