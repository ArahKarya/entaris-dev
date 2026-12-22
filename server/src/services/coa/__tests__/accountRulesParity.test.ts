import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { ROOT_TYPE_BY_PREFIX } from '../accountRules';
import { CASH_FLOW_CATEGORIES, REPORT_GROUPS_BY_ROOT_TYPE } from '../reportAttributes';

// client/src/lib/accountRules.ts mirrors the prefix table; read it as text so the two cannot drift.
const CLIENT_FILE = path.resolve(__dirname, '../../../../../client/src/lib/accountRules.ts');

function clientTable(): Record<string, string> {
  const source = fs.readFileSync(CLIENT_FILE, 'utf8');
  const block = source.match(/ROOT_TYPE_BY_PREFIX[^=]*=\s*\{([^}]*)\}/);
  if (!block) throw new Error('ROOT_TYPE_BY_PREFIX not found in the client accountRules.ts');
  const rows = [...block[1].matchAll(/'(\d)':\s*'([A-Z]+)'/g)];
  return Object.fromEntries(rows.map((m) => [m[1], m[2]]));
}

describe('client accountRules parity', () => {
  it('has the same prefix table as the server', () => {
    expect(clientTable()).toEqual(ROOT_TYPE_BY_PREFIX);
  });

  it('uses the same number pattern', () => {
    const source = fs.readFileSync(CLIENT_FILE, 'utf8');
    expect(source).toContain('const NUMBER_PATTERN = /^[1-8](\\.\\d+)*$/;');
  });

  it('has the same report groups per root type and cash flow categories (E2-R22)', () => {
    const source = fs.readFileSync(CLIENT_FILE, 'utf8');
    const block = source.match(/REPORT_GROUPS_BY_ROOT_TYPE[^=]*=\s*\{([\s\S]*?)\}[^;{]*;/);
    if (!block) throw new Error('REPORT_GROUPS_BY_ROOT_TYPE not found in the client accountRules.ts');
    const rows = [...block[1].matchAll(/([A-Z]+):\s*\[([^\]]*)\]/g)].map((m) => [m[1], [...m[2].matchAll(/'([A-Z_]+)'/g)].map((v) => v[1])]);
    expect(Object.fromEntries(rows)).toEqual(REPORT_GROUPS_BY_ROOT_TYPE);
    const categories = source.match(/CASH_FLOW_CATEGORIES = \[([^\]]*)\]/);
    expect([...(categories?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map((m) => m[1])).toEqual([...CASH_FLOW_CATEGORIES]);
  });
});
