/**
 * One word for one thing (UI/UX 84). The list with the reasons is in docs/i18n/README.md ("Glosarium").
 * Lookup keys and codes are not texts, so only the values are read.
 */
import { describe, expect, it } from 'vitest';

type Tree = { [key: string]: string | Tree };
const files = import.meta.glob<{ default: Tree }>('./{id,en}/*.json', { eager: true });

const flat = (tree: Tree, path = ''): [string, string][] =>
  Object.entries(tree).flatMap(([key, value]) => (typeof value === 'string' ? [[path + key, value] as [string, string]] : flat(value, `${path}${key}.`)));

const FORBIDDEN: Record<'id' | 'en', RegExp> = {
  id: /\b(pelanggan|pemasok|vendor|draf|utang\w*|kewajiban|inquiry|approval|cut-over|kadaluarsa|supir|bpb|statement|di-void|void|bypass|inventori|audit trail|dashboard|aging|settlement|wac|gl|loaded|on track)\b/i,
  en: /\b(vendor|cut-over|audit log|wac|gl|stts?|bpb|loaded cogs|uang muka|accounts payable|voided)\b/i,
};

const texts = (lang: 'id' | 'en') =>
  Object.entries(files)
    .filter(([file]) => file.startsWith(`./${lang}/`))
    .flatMap(([file, mod]) => flat(mod.default).map(([key, value]) => [`${file}:${key}`, value.replace(/\{\{.*?\}\}|<[^>]+>|\w+(-\w+)*-(STT|stt)[\w-]*|JV-\w+/g, ' ')] as const));

describe('screen terms', () => {
  it.each(['id', 'en'] as const)('%s texts use the words of the glossary', (lang) => {
    expect(texts(lang).filter(([, text]) => FORBIDDEN[lang].test(text)).map(([key, text]) => `${key} = ${text}`)).toEqual([]);
  });
});
