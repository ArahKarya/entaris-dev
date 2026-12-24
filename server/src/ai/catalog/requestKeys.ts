// Which names a route reads from req.query or req.body without a Zod schema: directly, through an
// alias or destructuring, and in the helpers it hands the whole object or `req` to.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type RequestPart = 'query' | 'body';

interface Fn { node: ts.FunctionLikeDeclaration; file: string }

const MAX_DEPTH = 6;
const sources = new Map<string, ts.SourceFile>();

function sourceOf(file: string): ts.SourceFile {
  const hit = sources.get(file);
  if (hit) return hit;
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  sources.set(file, sf);
  return sf;
}

/** The name `name` has in the module of `st`, when `st` imports or re-exports it. */
function nameInModule(st: ts.ImportDeclaration | ts.ExportDeclaration, name: string): string | undefined {
  const names = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : st.exportClause;
  if (!names) return ts.isExportDeclaration(st) ? name : undefined; // export * from
  if (!ts.isNamedImports(names) && !ts.isNamedExports(names)) return undefined;
  const el = [...names.elements].find((e) => e.name.text === name);
  return el && (el.propertyName ?? el.name).text;
}

function findFunction(file: string, name: string, depth = 0): Fn | undefined {
  if (depth > MAX_DEPTH) return undefined;
  for (const st of sourceOf(file).statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === name && st.body) return { node: st, file };
    if (ts.isVariableStatement(st)) {
      const init = st.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name)?.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return { node: init, file };
    }
    if (!(ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) || !st.moduleSpecifier || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    const inner = spec.startsWith('.') ? nameInModule(st, name) : undefined;
    if (!inner) continue;
    const base = path.resolve(path.dirname(file), spec);
    const target = [`${base}.ts`, path.join(base, 'index.ts')].find((f) => fs.existsSync(f));
    const found = target && findFunction(target, inner, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** Whether `n` is the whole object: `req.query`, an alias of it, or one of them in a cast or with a default. */
function isWhole(n: ts.Expression, part: RequestPart, aliases: ReadonlySet<string>): boolean {
  if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n)) return isWhole(n.expression, part, aliases);
  if (ts.isBinaryExpression(n)) return isWhole(n.left, part, aliases);
  if (ts.isIdentifier(n)) return aliases.has(n.text);
  return ts.isPropertyAccessExpression(n) && n.name.text === part && /^_?req$|^\(req as /.test(n.expression.getText());
}

/** Names bound by `const { a, b: c, ...rest } = <whole>`; `rest` and a plain name become aliases. */
function bind(name: ts.BindingName, aliases: Set<string>, keys: Set<string>): void {
  if (ts.isIdentifier(name)) aliases.add(name.text);
  else if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      if (el.dotDotDotToken) bind(el.name, aliases, keys);
      else keys.add((el.propertyName ?? el.name).getText());
    }
  }
}

function collect(node: ts.Node, file: string, part: RequestPart, aliases: Set<string>, keys: Set<string>, depth: number): void {
  const whole = (n: ts.Expression) => isWhole(n, part, aliases);
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.initializer && whole(n.initializer)) bind(n.name, aliases, keys);
    if (ts.isPropertyAccessExpression(n) && whole(n.expression)) keys.add(n.name.text);
    if (ts.isElementAccessExpression(n) && whole(n.expression) && ts.isStringLiteral(n.argumentExpression)) keys.add(n.argumentExpression.text);
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && depth < MAX_DEPTH) {
      const { text: callee } = n.expression;
      n.arguments.forEach((arg, i) => {
        const spread = ts.isObjectLiteralExpression(arg) && arg.properties.some((p) => ts.isSpreadAssignment(p) && whole(p.expression));
        const request = ts.isIdentifier(arg) && arg.text === 'req';
        if (!spread && !request && !whole(arg)) return;
        const fn = findFunction(file, callee);
        const param = fn?.node.parameters[i];
        if (!fn?.node.body || !param) return;
        const inner = new Set<string>();
        if (!request) bind(param.name, inner, keys);
        collect(fn.node.body, fn.file, part, inner, keys, depth + 1);
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
}

export function requestKeys(handlers: readonly ts.Node[], file: string, part: RequestPart): string[] {
  const keys = new Set<string>();
  for (const h of handlers) collect(h, file, part, new Set(), keys, 0);
  return [...keys];
}
