// Title of an AIRA request: composed from the confirm_template of the tool and the values Entaris read
// itself, in the language of the reader. Nothing the agent wrote gets in: a part of the template in
// [brackets] whose value is missing is left out.

import { getTool } from '../ai/registry';
import type { Language } from '../utils/language';
import { CLEARED_LABELS } from './args';
import { AI_TOOL_DOC_PREFIX, CLEARED } from './constants';
import { CHOICES, CLEARED_LABELS_EN } from './requestTitleWords';

export interface TitleData {
  /** Per placeholder of the template: a name or number from Entaris, or a plain value of the call. */
  values: Record<string, string>;
  /** Fields the call empties. */
  cleared?: string[];
}

interface TitledPayload { tool?: string; confirm?: string; title?: TitleData }

const LOCALE: Record<Language, string> = { id: 'id-ID', en: 'en-US' };
const MONTHS: Record<Language, readonly string[]> = {
  id: ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};
const NUMBER = /^-?\d+(\.\d+)?$/;
/** Numbers that count something; any other one may be a code or a year and stays as it is. */
const COUNTS = new Set(['quantity', 'receivedQty', 'liters', 'volume', 'odometer', 'rate']);

const figure = (value: string, lang: Language): string => Number(value).toLocaleString(LOCALE[lang], { maximumFractionDigits: 4 });

function shown(name: string, value: string, lang: Language): string {
  const day = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(value);
  const month = day && MONTHS[lang][Number(day[2]) - 1];
  if (month) return [day[3] && Number(day[3]), month, day[1]].filter(Boolean).join(' ');
  if (COUNTS.has(name) && NUMBER.test(value)) return figure(value, lang);
  return Object.hasOwn(CHOICES, value) ? CHOICES[value][lang] : value;
}

/** Fills in what is known; undefined when a value is missing. */
function fill(text: string, values: Record<string, string>, lang: Language): string | undefined {
  let missing = false;
  const filled = text.replace(/(Rp )?\{(\w+)\}/g, (_m, money: string | undefined, name: string) => {
    const value = Object.hasOwn(values, name) ? values[name] : '';
    if (!value || value === CLEARED || (money && !NUMBER.test(value))) missing = true;
    return money ? `Rp ${figure(value, lang)}` : shown(name, value, lang);
  });
  return missing ? undefined : filled;
}

export function composeTitle(template: string, values: Record<string, string>, lang: Language): string {
  const whole = template.replace(/\[([^\]]*)\]/g, (_m, part: string) => fill(part, values, lang) ?? '');
  return whole.replace(/(Rp )?\{(\w+)\}/g, (part) => fill(part, values, lang) ?? '-');
}

function clearedText(cleared: readonly string[] | undefined, lang: Language): string {
  if (!cleared?.length) return '';
  const labels = lang === 'en' ? CLEARED_LABELS_EN : CLEARED_LABELS;
  return ` (${lang === 'en' ? 'cleared' : 'dikosongkan'}: ${cleared.map((name) => labels[name] ?? name).join(', ')})`;
}

export function titleFrom(tool: { confirm_template?: string; confirm_template_en?: string }, { values, cleared }: TitleData, lang: Language): string {
  const template = (lang === 'en' ? tool.confirm_template_en : undefined) ?? tool.confirm_template ?? '';
  return composeTitle(template, values, lang) + clearedText(cleared, lang);
}

/** The stored sentence of a request from before its data was kept: the filler for text of the agent and the old question are taken out. */
const withoutFiller = (sentence: string): string => sentence
  .replace(/\s*["“]?\[teks agen\]["”]?/g, '').replace(/\s*Setujui\?$/, '').replace(/\s{2,}/g, ' ').trim();

export function requestTitle(payload: TitledPayload, lang: Language): string {
  const tool = payload.title && payload.tool ? getTool(payload.tool) : undefined;
  return tool?.confirm_template ? titleFrom(tool, payload.title!, lang) : withoutFiller(payload.confirm ?? '');
}

/** A request with its title in the words of whoever reads it; as it is for the agent (no language). */
export function inReadersWords<T extends { documentType: string; payload: unknown }>(request: T, lang: Language | null): T {
  const payload = request.payload as TitledPayload | null;
  if (!lang || !request.documentType.startsWith(AI_TOOL_DOC_PREFIX) || !payload?.confirm) return request;
  return { ...request, payload: { ...payload, confirm: requestTitle(payload, lang) } };
}
