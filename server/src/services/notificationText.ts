// A notification in the language of its reader. It is stored and written in Indonesian; English is made when it
// is read or sent to a private Telegram chat, line by line from the dictionary. The title of an AIRA request in it
// is composed again from the data of the request.

import type { Prisma } from '@prisma/client';
import { translatorWith, type Translator } from '../i18n/translateMessage';
import { FIELD_VALUES, FREQUENCY_NAMES, NOTIFICATION_MESSAGES, REFERENCE_NAMES } from '../i18n/messages/notifications';
import { prisma } from '../lib/prisma';
import { AI_TOOL_DOC_PREFIX } from '../mcp/constants';
import { dayInWords, requestTitle } from '../mcp/requestTitle';
import { DEFAULT_LANGUAGE, resolveLanguage, type Language } from '../utils/language';
import { summaryInEnglish } from './airaSummaryEnglish';
import { figureInEnglish } from './comparisonWords';
import { companyDefaultLanguage } from './companyLanguage';

interface NotificationText { type: string; title: string; message: string }
/** Stored title of an AIRA request, and the one to show. */
interface RequestTitle { stored: string; shown: string }

/** Words of the server in the language of one reader. */
export type Words = Translator;
export const sameWords: Words = (text) => text;

const translate = translatorWith(NOTIFICATION_MESSAGES);
export const wordsIn = (lang: Language): Words => (lang === 'en' ? translate : sameWords);

/** The words for a person, by account or linked Telegram chat. Never throws. */
export async function wordsFor(where: { id: string } | { telegramChatId: string }): Promise<Words> {
  try {
    const user = await prisma.user.findFirst({ where, select: { language: true } });
    return wordsIn(user?.language ? resolveLanguage(user.language, null) : await companyDefaultLanguage());
  } catch {
    return wordsIn(DEFAULT_LANGUAGE);
  }
}
/** Stands for the title of the request while the line around it is translated. */
const TITLE = '\u0001';
/** The daily summary of AIRA (services/airaDailySummary.ts). */
const SUMMARY = 'aira_daily_summary';

/** Not a part of a link, of a document number or of a date with a time. */
const ISO_DAY = /(?<![\w/=.-])\d{4}-\d{2}-\d{2}(?![\w/-])/g;
/** As it is stored: "Rp 1.234.567,5", and "Rp 300000" of an older one. */
const STORED_RUPIAH = /\bRp (-?)(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?(?![\d.,]*\d)/g;

/** The input of a production run in kg: "(6.000,5 kg input". */
const STORED_INPUT_KG = /(?<=\()\d[\d.]*(?:,\d+)?(?= kg (?:new )?input\))/g;

const daysInWords = (text: string, lang: Language): string => text.replace(ISO_DAY, (day) => dayInWords(day, lang) ?? day);
const figuresInEnglish = (text: string): string => daysInWords(text, 'en').replace(STORED_INPUT_KG, figureInEnglish).replace(STORED_RUPIAH, (_m, minus: string, whole: string, rest?: string) =>
  `Rp ${minus}${Number(whole.replaceAll('.', '')).toLocaleString('en-US')}${rest ? `.${rest}` : ''}`);

/** The stored text with its dates as the screens write them. */
export function notificationInIndonesian<T extends NotificationText>(row: T): T {
  return { ...row, message: daysInWords(row.message, 'id') };
}

/** A line `kind: number` or `field: value` of an AIRA request (mcp/requestSummary.ts messageLines); undefined for any other line. */
function requestLineInEnglish(line: string): string | undefined {
  const [, name, value] = /^([^:]+): (.*)$/.exec(line) ?? [];
  if (name === undefined) return undefined;
  // The name of a tool argument, not a word like "Alasan" before what a person wrote.
  if (/^[a-z]\w*$/.test(name) && Object.hasOwn(FIELD_VALUES, value)) return `${name}: ${FIELD_VALUES[value]}`;
  if (!Object.hasOwn(REFERENCE_NAMES, name)) return undefined;
  const shown = value.replace(/, versi (\d+), (\d+) baris$/, ', version $1, $2 lines');
  return `${REFERENCE_NAMES[name]}: ${(name === 'Frekuensi' && FREQUENCY_NAMES[shown]) || shown}`;
}

function lineInEnglish(line: string): string {
  const ofRequest = requestLineInEnglish(line);
  if (ofRequest !== undefined) return ofRequest;
  const whole = translate(line);
  if (whole !== line) return whole;
  // A list of known parts, like "- 2026-12-05, masuk, Beras, gudang A" or "2 pertanyaan Customer, 1 Penawaran tanpa jawaban."
  const [, dash, body, stop] = /^(- )?(.*?)(\.?)$/s.exec(line)!;
  return `${dash ?? ''}${body.split(', ').map(translate).join(', ')}${stop}`;
}

export function notificationInEnglish<T extends NotificationText>(row: T, request?: RequestTitle): T {
  const title = translate(row.title);
  if (row.type === SUMMARY) return { ...row, title, message: figuresInEnglish(summaryInEnglish(row.message)) };
  const held = request?.stored ? row.message.split(request.stored).join(TITLE) : row.message;
  const message = figuresInEnglish(held.split('\n').map(lineInEnglish).join('\n')).split(TITLE).join(request?.shown ?? '');
  return { ...row, title, message };
}

const requestIdOf = (metadata: unknown): string | undefined => {
  const id = (metadata as { requestId?: unknown } | null)?.requestId;
  return typeof id === 'string' ? id : undefined;
};

/** The titles of the AIRA requests that notifications are about, per request. */
async function requestTitles(ids: string[]): Promise<Map<string, RequestTitle>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.approvalRequest.findMany({
    where: { id: { in: ids }, documentType: { startsWith: AI_TOOL_DOC_PREFIX } }, select: { id: true, payload: true },
  });
  return new Map(rows.map(({ id, payload }) => {
    const stored = payload as { tool?: string; confirm?: string } | null;
    return [id, { stored: stored?.confirm ?? '', shown: requestTitle(stored ?? {}, 'en') }];
  }));
}

/** One notification about a request, for people who do not share a language. */
export async function translatorFor(metadata: unknown): Promise<(row: NotificationText) => NotificationText> {
  const id = requestIdOf(metadata);
  const title = id ? (await requestTitles([id])).get(id) : undefined;
  return (row) => notificationInEnglish(row, title);
}

/** Notifications as a screen shows them; an agent (no language) gets them as they are stored. */
export async function inReaderLanguage<T extends NotificationText & { metadata?: Prisma.JsonValue | Prisma.InputJsonValue }>(rows: T[], lang: Language | null): Promise<T[]> {
  if (!lang) return rows;
  if (lang === 'id') return rows.map(notificationInIndonesian);
  const titles = await requestTitles([...new Set(rows.flatMap((n) => requestIdOf(n.metadata) ?? []))]);
  return rows.map((n) => notificationInEnglish(n, titles.get(requestIdOf(n.metadata) ?? '')));
}
