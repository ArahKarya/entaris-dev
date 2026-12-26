import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { RequestHandler, Router } from 'express';
import { requireAnyPerm, requireImportRight, requirePerm, requireWrite } from '../../middleware/auth';
import { stockOpnameGate } from '../../routes/stockOpnameGate';
import type { ApiMount } from './mcpHarness';

const SRC = path.resolve(__dirname, '../..');
const GATES: Readonly<Record<string, (module: string) => RequestHandler>> = { requirePerm, requireWrite };
/** Gates that index.ts mounts by name, without a module. */
const NAMED_GATES: Readonly<Record<string, RequestHandler>> = { requireImportRight: requireImportRight as RequestHandler, stockOpnameGate: stockOpnameGate as RequestHandler };
const open: RequestHandler = (_req, _res, next) => next();

/** The one mount whose gate index.ts writes out in place. */
const dashboardGate: RequestHandler = (req, res, next) =>
  (['/stock-alerts', '/negative-stock'].includes(req.path) ? requireAnyPerm(['reports', 'inventory']) : requirePerm('reports'))(req, res, next);

/**
 * Every router index.ts mounts below /api behind the login, with its gate, in the same order: read from
 * the source, since importing index.ts starts the server. A mount written in another way throws here.
 */
export async function apiMountsOfIndex(): Promise<ApiMount[]> {
  const source = readFileSync(path.join(SRC, 'index.ts'), 'utf8');
  const files = new Map([...source.matchAll(/^import (\w+)(?:, \{[^}]*\})? from '(\.\/routes\/[^']+)'/gm)].map((m) => [m[1], m[2]]));
  const guarded = source.slice(source.indexOf("app.use('/api', authMiddleware)"));
  const mounts: ApiMount[] = [];
  for (const [, at, rest] of guarded.matchAll(/^\s*app\.use\(\s*'\/api(\/[^']+)',([\s\S]*?)\);/gm)) {
    const [, gate, module, named, router] = /^\s*(?:(\w+)\('(\w+)'\),\s*|(\w+),\s*)?(\w+)\s*$/.exec(rest) ?? [];
    const name = router ?? (at === '/dashboard' ? 'dashboardRoutes' : '');
    const file = files.get(name);
    if (!file || (gate && !GATES[gate]) || (named && !NAMED_GATES[named])) throw new Error(`apiMounts: cannot read the mount of /api${at}`);
    const base = path.join(SRC, file); // named in full: tsx does not resolve a directory (scripts/mcp-load.ts)
    const { default: loaded } = (await import(existsSync(`${base}.ts`) ? `${base}.ts` : path.join(base, 'index.ts'))) as { default: Router };
    mounts.push([at, gate ? GATES[gate](module) : named ? NAMED_GATES[named] : router ? open : dashboardGate, loaded]);
  }
  return mounts;
}
