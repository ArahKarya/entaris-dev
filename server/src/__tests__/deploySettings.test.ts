// Guard: a setting the server reads must reach a deployment. Names in code = docker-compose.yml = the
// example env files = the guides; a name missing from compose is silently ignored in the container.
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from '../mcp/crypto';
import { getChatLimits, getEngineConfig, getRetentionDays } from '../services/chat/config';

const REPO = path.resolve(__dirname, '../../..');
const SRC = path.resolve(__dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(REPO, file), 'utf8');
const sorted = (names: Iterable<string>): string[] => [...new Set(names)].sort();
const without = (names: string[], removed: string[]): string[] => names.filter((n) => !removed.includes(n));
const matches = (text: string, re: RegExp): string[] => [...text.matchAll(re)].map((m) => m[1]);

/** Read by the Node runtime itself, so no source file names it. */
const RUNTIME = ['TZ'];
/** Read by code, deliberately not a deployment setting. */
const NOT_A_DEPLOY_SETTING: Record<string, string> = {
  AI_CATALOG_PATH: 'test/dev override; the image ships dist/ai/catalog.json',
  PDF_BUNDLE_PATH: 'test/dev override; the image ships server/pdf-dist',
  PGAPPNAME: 'set by the data repair scripts for their own database connection',
  DB_DOCKER_SERVICE: 'backup from a development host into the compose database',
};
/** Only for a server without Docker: a development switch, and a folder the image fixes inside its volume. */
const WITHOUT_DOCKER = ['DISABLE_LOGIN_RATE_LIMIT', 'UPLOAD_DIR'];
/** Fixed or assembled by compose, so not something .env.docker.example offers. */
const FIXED_BY_COMPOSE = ['DATABASE_URL', 'NODE_ENV', 'UPLOADS_DIR'];
const COMPOSE_ONLY = ['POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB'];

const isAiraSetting = (name: string): boolean =>
  /^(AIRA|MCP)_/.test(name) || name === 'PUBLIC_BASE_URL' || name === 'APP_BASE_URL';

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sourceFiles(full);
    return e.name.endsWith('.ts') ? [full] : [];
  });
}

const sources = sourceFiles(SRC).map((file) => ({ file: path.relative(SRC, file), text: fs.readFileSync(file, 'utf8') }));
const codeNames = sorted(
  sources.flatMap(({ text }) => [
    ...matches(text, /\benv\.([A-Z][A-Z0-9_]+)\b/g),
    ...matches(text, /\bintEnv\(env, '([A-Z0-9_]+)'/g),
    ...matches(text, /\benvMs\('([A-Z0-9_]+)'/g),
  ]),
);
const deployNames = without(codeNames, [...Object.keys(NOT_A_DEPLOY_SETTING), ...WITHOUT_DOCKER]);

const compose = read('docker-compose.yml');
const exampleNames = (file: string): string[] => sorted(matches(read(file), /^(?:# )?([A-Z][A-Z0-9_]+)=/gm));

describe('deploy settings: code = compose = examples = guides', () => {
  it('finds every setting: names are only read directly or through the two known helpers', () => {
    const dynamic = sources.filter(({ text }) => /\benv\[/.test(text)).map(({ file }) => file);
    expect(dynamic.sort()).toEqual(['services/backupService.ts', 'services/chat/config.ts']);
    for (const name of [...Object.keys(NOT_A_DEPLOY_SETTING), ...WITHOUT_DOCKER]) expect(codeNames).toContain(name);
  });

  it('docker-compose.yml passes every setting to the app', () => {
    const appEnv = compose.slice(compose.indexOf('  app:'), compose.indexOf('    volumes:', compose.indexOf('  app:')));
    expect(sorted(matches(appEnv, /^ {6}([A-Z][A-Z0-9_]+):/gm))).toEqual(sorted([...deployNames, ...RUNTIME]));
  });

  it('.env.docker.example lists exactly the names docker-compose.yml reads', () => {
    const interpolated = sorted(matches(compose, /\$\{([A-Z][A-Z0-9_]+)[:}]/g));
    expect(exampleNames('.env.docker.example')).toEqual(interpolated);
    expect(interpolated).toEqual(sorted([...without(deployNames, FIXED_BY_COMPOSE), ...RUNTIME, ...COMPOSE_ONLY]));
  });

  it('server/.env.example lists every setting a server without Docker can use', () => {
    expect(exampleNames('server/.env.example')).toEqual(sorted([...deployNames, ...WITHOUT_DOCKER, ...RUNTIME]));
  });

  it('the guides document exactly the AIRA settings the code reads', () => {
    // The troubleshooting table lists error codes of answers, which look like settings.
    const settingsPart = (text: string) => text.replace(/^## 7\. Pemecahan masalah$[\s\S]*?(?=^## )/m, '');
    const rows = ['PANDUAN-KLIEN-MCP.md', 'PANEL-CHAT.md'].flatMap((doc) =>
      matches(settingsPart(read(`docs/ai-tools/${doc}`)), /^\| `([A-Z][A-Z0-9_]+)` \|/gm),
    );
    expect(sorted(rows)).toEqual(codeNames.filter(isAiraSetting));
  });

  it('the examples carry names only: no AIRA setting has a value', () => {
    for (const file of ['.env.docker.example', 'server/.env.example']) {
      const filled = [...read(file).matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=(.*)$/gm)]
        .filter(([, name, value]) => isAiraSetting(name) && value.trim() !== '')
        .map(([line]) => line);
      expect(filled, file).toEqual([]);
    }
  });

  it('an empty value (what compose passes for an unset name) means the built-in default', () => {
    const empty = Object.fromEntries(codeNames.filter(isAiraSetting).map((n) => [n, ''])) as NodeJS.ProcessEnv;
    expect(getEngineConfig(empty)).toEqual(getEngineConfig({}));
    expect(getChatLimits(empty)).toEqual(getChatLimits({}));
    expect(getRetentionDays(empty)).toBeUndefined();
  });
});

describe('PDF bundle', () => {
  it('every way to deploy builds it and puts it where the server looks', () => {
    for (const file of ['Dockerfile', 'Dockerfile.allinone', 'deploy.sh']) {
      const text = read(file);
      expect(text.includes('npm run build:pdf'), file).toBe(true);
      expect(/pdf-dist \S*server\/pdf-dist/.test(text), file).toBe(true);
    }
  });
});

describe('network section of the MCP client guide', () => {
  const guide = read('docs/ai-tools/PANDUAN-KLIEN-MCP.md');
  const nginx = /location ~\* (\S+) \{ return 404; \}/.exec(guide)?.[1];
  const tunnel = /path: \(\?i\)(\S+)/.exec(guide)?.[1];

  // [request target as sent, path the proxy matches]: Nginx decodes %xx, merges slashes and cuts at ? or #, but keeps
  // a backslash; Express turns a backslash before # into a slash. fetch would normalize these, so they are sent raw.
  const TARGETS: [string, string][] = [
    ['/mcp', '/mcp'],
    ['/mcp/', '/mcp/'],
    ['/MCP', '/MCP'],
    ['/Mcp/Health', '/Mcp/Health'],
    ['/mcp//', '/mcp/'],
    ['/mcp?mode=compact', '/mcp'],
    ['/mcp\\#', '/mcp\\'],
    ['/MCP\\?mode=compact#', '/MCP\\'],
    ['/mcp\u00a0', '/mcp\u00a0'],
    ['//a@b/mcp#', '/a@b/mcp'],
    ['/api/ai/mcp/status', '/api/ai/mcp/status'],
    ['/api/files/dl/T', '/api/files/dl/T'],
  ];
  const send = (port: number, method: string, target: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: target, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });

  it('its proxy rules close every spelling Express routes to /mcp, and leave the application open', async () => {
    expect(nginx).toBeTruthy();
    expect(tunnel).toBe(nginx);
    const rule = new RegExp(nginx as string, 'i');

    const app = express();
    const mcp = express.Router(); // the routes of mcp/router.ts
    mcp.get('/health', (_req, res) => { res.send('mcp'); });
    mcp.post('/', (_req, res) => { res.send('mcp'); });
    app.use('/mcp', mcp);
    app.use((_req, res) => { res.status(404).end(); });
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const reached: string[] = [];
      for (const [target, proxyPath] of TARGETS) {
        const answers = [await send(port, 'POST', target), await send(port, 'GET', target)];
        if (!answers.includes(200)) continue;
        reached.push(target);
        expect(rule.test(proxyPath), target).toBe(true);
      }
      expect(reached).toEqual(expect.arrayContaining(['/mcp', '/MCP', '/Mcp/Health', '/mcp\\#', '/MCP\\?mode=compact#']));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    for (const open of ['/', '/api/ai/mcp/status', '/api/files/dl/T', '/settings/mcp']) expect(rule.test(open), open).toBe(false);
  });

  it('MCP_SECRET_KEY filled with the current JWT_SECRET keeps stored signing secrets readable', () => {
    const before = { JWT_SECRET: 'jwt-now' } as NodeJS.ProcessEnv;
    const stored = encryptSecret('entsig_x', before);
    const kept = { MCP_SECRET_KEY: 'jwt-now', JWT_SECRET: 'jwt-rotated' } as NodeJS.ProcessEnv;
    expect(decryptSecret(stored, kept)).toBe('entsig_x');
    expect(() => decryptSecret(stored, { ...before, MCP_SECRET_KEY: 'a-new-key' })).toThrow();
  });
});
