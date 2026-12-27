// Values of a comparison (approvalEditRequests.ts) in the language of its reader. The details of a production
// edit are stored as Indonesian text; they are put in the reader's words when read, and stay as stored for a
// reader without a language (the agent).

import type { Language } from '../utils/language';

export const LOCALES: Record<Language, string> = { id: 'id-ID', en: 'en-US' };

/** As productionEditDetails.ts writes a time: "21/12/2026 07.00". */
const MOMENT = /\b(\d{2})\/(\d{2})\/(\d{4}) (\d{2})\.(\d{2})\b/g;
/** An amount in Indonesian digits: "1.500,5". */
const FIGURE = '-?\\d[\\d.]*(?:,\\d+)?';
const DOWNTIME = new RegExp(`(^|; )([^;]*?) (${FIGURE}) menit(?=[,;]|$)`, 'g');
const COST_RATE = new RegExp(`: (${FIGURE})(?= \\(\\w+, [\\w-]+\\)(?:;|$))`, 'g');
/** Kinds of downtime that are not the same word in English (client run-form-utils.ts DOWNTIME_CATEGORIES). */
const DOWNTIME_KINDS_EN: Readonly<Record<string, string>> = { Lain: 'Other' };

export const figureInEnglish = (text: string): string =>
  Number(text.replaceAll('.', '').replace(',', '.')).toLocaleString(LOCALES.en, { maximumFractionDigits: 4 });

/** "21 Des 2026 07.00" / "Dec 21, 2026 07:00", as the screens write a date. */
const momentsIn = (text: string, lang: Language): string => text.replace(MOMENT, (_m, day: string, month: string, year: string, hour: string, minute: string) => {
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`).toLocaleDateString(LOCALES[lang], { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return `${date} ${hour}${lang === 'en' ? ':' : '.'}${minute}`;
});

const IN_ENGLISH: Readonly<Record<string, (text: string) => string>> = {
  downtimes: (text) => text.replace(DOWNTIME, (_m, start: string, kind: string, minutes: string) => `${start}${DOWNTIME_KINDS_EN[kind] ?? kind} ${figureInEnglish(minutes)} minutes`),
  costs: (text) => text.replace(COST_RATE, (_m, rate: string) => `: ${figureInEnglish(rate)}`),
  hppOverride: figureInEnglish,
};
const WITH_TIMES: ReadonlySet<string> = new Set(['window', 'break', 'machines']);

/** One side of a detail row. Only the parts the server wrote change: notes, references and names stay. */
export function detailInWords(key: string, text: string | null, lang: Language | null): string | null {
  if (text === null || lang === null) return text;
  if (WITH_TIMES.has(key)) return momentsIn(text, lang);
  return lang === 'en' && Object.hasOwn(IN_ENGLISH, key) ? IN_ENGLISH[key](text) : text;
}
