import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Language } from '../../../utils/language';
import { auditActionText, auditDocumentNumber, auditEntityText } from '../auditText';

const CLIENT = join(__dirname, '../../../../../client/src');
const table = (name: string): [string, string][] => {
  const source = readFileSync(join(CLIENT, 'lib/auditDiff.ts'), 'utf8');
  const body = new RegExp(`const ${name}[^=]*= \\{([\\s\\S]*?)\\n\\};`).exec(source)?.[1] ?? '';
  return [...body.matchAll(/(\w+): '(\w+)'/g)].map((m) => [m[1], m[2]]);
};

describe('audit trail export texts', () => {
  it.each<Language>(['id', 'en'])('uses the names of the screen (%s)', (lang) => {
    const screen = JSON.parse(readFileSync(join(CLIENT, `locales/${lang}/common.json`), 'utf8')).auditDiff as Record<'actions' | 'entities', Record<string, string>>;
    const actions = table('ACTION_KEYS');
    const entities = [...table('ENTITY_KEYS'), ...Object.keys(screen.entities).map((key): [string, string] => [key, key])];
    expect(actions.length).toBeGreaterThan(30);
    expect(actions.map(([code]) => auditActionText(lang, code))).toEqual(actions.map(([, key]) => screen.actions[key]));
    expect(entities.map(([name]) => auditEntityText(lang, name))).toEqual(entities.map(([, key]) => screen.entities[key]));
  });

  it('leaves a name it does not know as stored, and finds the number in the old values too', () => {
    expect(auditActionText('id', 'PRODUCTION_HPP_LOWERED')).toBe('Turunkan HPP produksi');
    expect(auditActionText('id', 'NEW_ACTION')).toBe('NEW_ACTION');
    expect(auditEntityText('id', 'Something-New')).toBe('Something-New');
    expect(auditEntityText('id', 'purchase-orders')).toBe('Purchase Order');
    expect(auditDocumentNumber({ oldValues: { invoiceNumber: 'INV-1' }, newValues: { invoiceNumber: 'INV-2' } })).toBe('INV-2');
    expect(auditDocumentNumber({ oldValues: { invoiceNumber: 'INV-1' }, newValues: null })).toBe('INV-1');
    expect(auditDocumentNumber({ oldValues: null, newValues: ['x'] })).toBeUndefined();
  });
});
