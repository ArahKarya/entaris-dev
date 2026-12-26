import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, MODULES } from '../../constants/modules';
import { SYSTEM_ACCOUNT_ROLES } from '../../types/systemAccounts';
import { notificationInEnglish } from '../../services/notificationText';
import { translateLabel } from '../translateFields';

/** Labels the server hands to a screen as data; the routes put them in the reader's language with translateFields. */
const untranslated = (texts: readonly string[], english = translateLabel): string[] => [...new Set(texts)].filter((text) => english(text) === text);
const titleInEnglish = (title: string): string => notificationInEnglish({ type: 'x', title, message: '' }).title;

/** Same word in both languages. */
const SAME = new Set(['Sales Order', 'Purchase Order', 'Proforma Invoice', 'CRM', 'Master Data', 'Maintenance & Work Order', 'Invoice']);

describe('texts the server shows as data exist in English', () => {
  it('system account roles', () => {
    expect(untranslated(Object.values(SYSTEM_ACCOUNT_ROLES).flatMap((r) => [r.label, r.description]))).toEqual([]);
  });

  it('modules and extra rights of the role matrix', () => {
    const texts = [...MODULES.flatMap((m) => [m.label, m.group]), ...CAPABILITIES.map((c) => c.label)];
    expect(untranslated(texts).filter((t) => !SAME.has(t))).toEqual([]);
  });

  it('titles of notifications', () => {
    const root = path.resolve(__dirname, '../..');
    const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts') && !f.includes('__tests__') && !f.includes('.test.'));
    const titles = files.flatMap((f) => {
      const source = fs.readFileSync(path.join(root, f), 'utf8');
      if (!/notify(Users|Approvers|Everyone|Role|Roles|Requester|OfficeUsers)\w*\(|notifications?\.create/.test(source)) return [];
      return [...source.matchAll(/\btitle: (['`])((?:(?!\1).)+)\1/g)].map((m) => {
        let n = 0;
        return m[2].replace(/\$\{[^}]*\}/g, () => `{${n++}}`);
      });
    });
    expect(titles.length).toBeGreaterThan(10);
    expect(untranslated(untranslated(titles, titleInEnglish))).toEqual([]);
  });
});
