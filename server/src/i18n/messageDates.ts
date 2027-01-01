/**
 * Days in a server message as the screens show them (client lib/format.ts formatDate 'medium'): "31 Des 2026" in
 * Indonesian, "Dec 31, 2026" in English, never "2026-12-31" (screen check L2). Only a valid day that stands alone is
 * changed, so document numbers and codes keep their digits.
 */
import type { Language } from '../utils/language';

const ISO_DAY = /(?<![\w-])(\d{4})-(\d{2})-(\d{2})(?![\w-]|T\d)/g;
const LOCALES: Record<Language, string> = { id: 'id-ID', en: 'en-US' };
const formats = new Map<Language, Intl.DateTimeFormat>();

function formatOf(lang: Language): Intl.DateTimeFormat {
  const known = formats.get(lang);
  if (known) return known;
  const made = new Intl.DateTimeFormat(LOCALES[lang], { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  formats.set(lang, made);
  return made;
}

export function readableDates(text: string, lang: Language): string {
  return text.replace(ISO_DAY, (whole, y: string, m: string, d: string) => {
    const day = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    const valid = day.getUTCFullYear() === Number(y) && day.getUTCMonth() === Number(m) - 1 && day.getUTCDate() === Number(d);
    return valid ? formatOf(lang).format(day) : whole;
  });
}
