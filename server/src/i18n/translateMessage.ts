/**
 * Translates Indonesian server messages (`error` / `message` in API responses) to English.
 * Exact entries are looked up first, then pattern entries (most specific first). Text captured by a
 * pattern placeholder is translated recursively, so `Gagal kirim: {0}` also translates a known `{0}`.
 * Unknown messages are returned unchanged. Indonesian is the source language, so `id` is a no-op.
 */
import type { Language } from '../utils/language';
import type { MessageDictionary } from './types';
import { AIRA_MESSAGES } from './messages/aira';
import { CRM_MESSAGES } from './messages/crm';
import { DATA_MESSAGES } from './messages/data';
import { EAM_MESSAGES } from './messages/eam';
import { FINANCE_MESSAGES } from './messages/finance';
import { INVENTORY_MESSAGES } from './messages/inventory';
import { PURCHASING_MESSAGES } from './messages/purchasing';
import { REPAIR_MESSAGES } from './messages/repair';
import { SALES_MESSAGES } from './messages/sales';
import { SYSTEM_MESSAGES } from './messages/system';
import { DELIVERY_MESSAGES } from './messages/delivery';
import { DELIVERY_RETURN_MESSAGES } from './messages/deliveryReturn';
import { VAT_MESSAGES } from './messages/vat';
import { STOCK_COUNT_MESSAGES } from './messages/stockCount';
import { YEAR_REPAIR_MESSAGES } from './messages/yearRepair';
import { ASSET_TAX_MESSAGES } from './messages/assetTax';
import { PAYMENT_REST_MESSAGES } from './messages/paymentRest';
import { CONSIGNMENT_MESSAGES } from './messages/consignment';

export const MESSAGE_DICTIONARIES: readonly MessageDictionary[] = [
  SYSTEM_MESSAGES,
  SALES_MESSAGES,
  PURCHASING_MESSAGES,
  INVENTORY_MESSAGES,
  FINANCE_MESSAGES,
  EAM_MESSAGES,
  AIRA_MESSAGES,
  DATA_MESSAGES,
  CRM_MESSAGES,
  REPAIR_MESSAGES,
  DELIVERY_MESSAGES,
  DELIVERY_RETURN_MESSAGES,
  VAT_MESSAGES,
  STOCK_COUNT_MESSAGES,
  YEAR_REPAIR_MESSAGES,
  ASSET_TAX_MESSAGES,
  PAYMENT_REST_MESSAGES,
  CONSIGNMENT_MESSAGES,
];

const PLACEHOLDER = /\{(\d+)\}/g;
const MAX_DEPTH = 3;

interface CompiledPattern {
  key: string;
  regex: RegExp;
  /** Placeholder index for each capture group, in order of appearance in the key. */
  slots: number[];
  english: string;
  /** Length of the literal (non-placeholder) text; longer = more specific, tried first. */
  weight: number;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const isPatternKey = (key: string): boolean => /\{\d+\}/.test(key);

function compilePattern(key: string, english: string): CompiledPattern {
  const slots: number[] = [];
  let source = '';
  let last = 0;
  for (const m of key.matchAll(PLACEHOLDER)) {
    source += escapeRegex(key.slice(last, m.index));
    source += '([\\s\\S]*?)';
    slots.push(Number(m[1]));
    last = (m.index ?? 0) + m[0].length;
  }
  source += escapeRegex(key.slice(last));
  const weight = key.replace(PLACEHOLDER, '').length;
  return { key, regex: new RegExp(`^${source}$`), slots, english, weight };
}

function buildIndex(dictionaries: readonly MessageDictionary[]) {
  const exact = new Map<string, string>();
  const patterns: CompiledPattern[] = [];
  for (const dict of dictionaries) {
    for (const [key, english] of Object.entries(dict)) {
      if (isPatternKey(key)) patterns.push(compilePattern(key, english));
      else exact.set(key, english);
    }
  }
  patterns.sort((a, b) => b.weight - a.weight);
  return { exact, patterns };
}

type Index = ReturnType<typeof buildIndex>;

const INDEX = buildIndex(MESSAGE_DICTIONARIES);

function toEnglish(text: string, depth: number, index: Index): string {
  const exact = index.exact.get(text);
  if (exact !== undefined) return exact;
  if (depth >= MAX_DEPTH) return text;
  for (const p of index.patterns) {
    const m = p.regex.exec(text);
    if (!m) continue;
    const values = new Map<number, string>();
    p.slots.forEach((slot, i) => values.set(slot, toEnglish(m[i + 1] ?? '', depth + 1, index)));
    return p.english.replace(PLACEHOLDER, (whole, n: string) => values.get(Number(n)) ?? whole);
  }
  return text;
}

export function translateMessage(text: string, lang: Language): string {
  if (lang !== 'en' || !text) return text;
  return toEnglish(text, 0, INDEX);
}

export type Translator = (text: string) => string;

/** A translator that also knows `extra`, for texts whose short patterns must not touch the messages of answers. */
export function translatorWith(extra: MessageDictionary): Translator {
  const index = buildIndex([...MESSAGE_DICTIONARIES, extra]);
  return (text) => toEnglish(text, 0, index);
}

/** True when the dictionary has an exact or pattern entry that matches `text` (used by the coverage test). */
export function hasTranslation(text: string): boolean {
  if (INDEX.exact.has(text)) return true;
  return INDEX.patterns.some((p) => p.key === text || p.regex.test(text));
}
