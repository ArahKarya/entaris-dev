// Shared scanner of the invoice outstanding writer guards (salesInvoiceOutstandingWriters.test.ts,
// purchaseInvoiceOutstandingWriters.test.ts). Checks source text with the TypeScript AST: an
// update / updateMany / upsert on the invoice delegate, or a claimCancel on it, whose `data` holds
// `outstanding` or `status` (or cannot be read statically), and raw `UPDATE <table>`.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

export const SRC = join(__dirname, '../..');

const KEYS = new Set(['outstanding', 'status']);
const WRITE_METHODS = new Set(['update', 'updateMany', 'upsert']);

export function sourceFiles(dir: string): string[] {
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

/** True when an object literal sets one of KEYS, or spreads something that might. */
function literalTouches(obj: ts.ObjectLiteralExpression, sf: ts.SourceFile): boolean {
  return obj.properties.some((p) => ts.isSpreadAssignment(p) || KEYS.has(propName(p, sf) ?? ''));
}

/** `data` given as a variable: its initializer, or any later `name.outstanding =` / `name.status =`. */
function identifierTouches(id: ts.Identifier, sf: ts.SourceFile, text: string): boolean {
  const name = id.text;
  if (new RegExp(`\\b${name}\\.(outstanding|status)\\s*=`).test(text)) return true;
  let found: boolean | null = null;
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) {
      found = ts.isObjectLiteralExpression(n.initializer) ? literalTouches(n.initializer, sf) : true;
    }
    if (found === null) ts.forEachChild(n, visit);
  };
  visit(sf);
  return found ?? true;
}

function dataTouches(data: ts.Expression | undefined, sf: ts.SourceFile, text: string): boolean {
  if (!data) return false;
  if (ts.isObjectLiteralExpression(data)) return literalTouches(data, sf);
  if (ts.isIdentifier(data)) return identifierTouches(data, sf, text);
  return true;
}

function dataOf(arg: ts.Expression | undefined, sf: ts.SourceFile): ts.Expression | undefined {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return arg;
  const p = arg.properties.find((x) => propName(x, sf) === 'data');
  if (!p) return undefined;
  if (ts.isPropertyAssignment(p)) return p.initializer;
  if (ts.isShorthandPropertyAssignment(p)) return p.name;
  return arg;
}

/** The invoice model guarded: its Prisma delegate name and its table. */
export interface OutstandingTarget {
  delegate: 'salesInvoice' | 'purchaseInvoice';
  table: 'sales_invoices' | 'purchase_invoices';
}

/** Line numbers of writes to the target invoice's outstanding or status in `text`. */
export function findOutstandingWriters(target: OutstandingTarget, file: string, text: string): number[] {
  const rawUpdate = new RegExp(`update\\s+"?${target.table}"?`, 'i');
  // Every writer names the delegate or the table: skip the parse for the files that name neither.
  if (!text.includes(`.${target.delegate}`) && !rawUpdate.test(text)) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const isDelegate = (e: ts.Expression) => ts.isPropertyAccessExpression(e) && e.name.text === target.delegate;
  const lines: number[] = [];
  const at = (n: ts.Node) => lines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isPropertyAccessExpression(callee) && WRITE_METHODS.has(callee.name.text) && isDelegate(callee.expression)) {
        const arg = n.arguments[0];
        const touches = callee.name.text === 'upsert' || dataTouches(dataOf(arg, sf), sf, text);
        if (touches) at(n);
      }
      if (ts.isIdentifier(callee) && /^(try)?[cC]laimCancel$/.test(callee.text) && n.arguments[0] && isDelegate(n.arguments[0])) {
        if (dataTouches(n.arguments[2], sf, text)) at(n);
      }
    }
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n))
      && rawUpdate.test(n.text)) {
      at(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return lines;
}
