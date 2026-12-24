/** Source checks of the AIRA options (plan step 13 §2.11): one writer, off by default, a test row per guard. */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { AIRA_SWITCHES } from '../airaSwitches';
import { GUARD_PROBES } from '../../__tests__/helpers/airaParityMatrix';

const SERVER = join(__dirname, '../../..');
const OWNER = 'src/services/airaSwitches.ts';

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(join(SERVER, dir), { withFileTypes: true, recursive: true })
    .filter((f) => f.isFile() && ext.test(f.name))
    .map((f) => relative(SERVER, join(f.parentPath, f.name)))
    .filter((f) => !f.includes('__tests__') && !f.includes('node_modules'));
}
const read = (file: string): string => readFileSync(join(SERVER, file), 'utf8');

const MODEL_WRITE = /airaSwitch\s*(?:\)|\])?\s*\.\s*(?:create|update|upsert|delete)\w*/;
const SQL_WRITE = /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|COPY|MERGE\s+INTO)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?aira_switches\b/i;

describe('AIRA options', () => {
  it('has the scans that would catch a second writer', () => {
    expect(MODEL_WRITE.test('await tx.airaSwitch.upsert({')).toBe(true);
    expect(SQL_WRITE.test('insert into "aira_switches" (key)')).toBe(true);
    expect(MODEL_WRITE.test(read(OWNER))).toBe(true);
  });

  it('are written by services/airaSwitches.ts only: no route, boot code, script or seed', () => {
    const writers = [...files('src', /\.(?:ts|js|mjs)$/), ...files('prisma', /\.(?:ts|js|mjs)$/), ...files('scripts', /\.(?:ts|js|mjs)$/)]
      .filter((f) => { const text = read(f); return MODEL_WRITE.test(text) || SQL_WRITE.test(text); });
    expect(writers).toEqual([OWNER]);
  });

  it('are switched on by no migration and by no environment variable', () => {
    expect(files('prisma', /\.sql$/).filter((f) => SQL_WRITE.test(read(f)))).toEqual([]);
    expect(read(OWNER)).not.toContain('process.env');
    expect(read('prisma/schema.prisma')).toMatch(/model AiraSwitch \{[^}]*enabled\s+Boolean\s+@default\(false\)/);
  });

  it('have their name and effect on the settings screen, in Indonesian and English', () => {
    const items = (lang: string) => JSON.parse(readFileSync(join(SERVER, `../client/src/locales/${lang}/aira.json`), 'utf8')).mcp.switches.items as Record<string, { name: string; effect: string }>;
    expect(Object.entries(items('id')).map(([key, { name }]) => [key, name])).toEqual(Object.entries(AIRA_SWITCHES).map(([key, { name }]) => [key, name]));
    expect(Object.keys(items('en'))).toEqual(Object.keys(AIRA_SWITCHES));
    for (const lang of ['id', 'en']) for (const [key, { effect }] of Object.entries(items(lang))) expect(effect, `${lang} ${key}`).toBeTruthy();
  });

  it('have a row in the parity matrix (P12) for every guard', () => {
    const guards = Object.entries(AIRA_SWITCHES).filter(([, s]) => s.kind === 'pengaman').map(([key]) => key);
    expect(Object.keys(GUARD_PROBES).sort()).toEqual(guards.sort());
  });
});
