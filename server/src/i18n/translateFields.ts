/**
 * Translates server-composed display text inside response data (not just `error`/`message`):
 * every string under one of `fields`, at any depth, is translated. Use it only on
 * endpoints whose listed fields hold fixed labels built by the server; user data in other fields
 * is left alone. Returns a copy; the input is never mutated.
 */
import type { Language } from '../utils/language';
import { LABEL_MESSAGES } from './messages/labels';
import { translatorWith } from './translateMessage';

/** Also knows labels that are account names as well, which a message must keep as the company wrote them. */
export const translateLabel = translatorWith(LABEL_MESSAGES);

export function translateFields<T>(value: T, lang: Language | null, fields: readonly string[]): T {
  if (lang !== 'en') return value;
  const wanted = new Set(fields);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object' || v instanceof Date) return v;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(v as Record<string, unknown>)) {
      out[key] = typeof child === 'string' && wanted.has(key) ? translateLabel(child) : walk(child);
    }
    return out;
  };
  return walk(value) as T;
}
