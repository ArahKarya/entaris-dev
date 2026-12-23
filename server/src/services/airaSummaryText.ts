/**
 * Lays out the AIRA daily summary (airaDailySummary.ts): sections of short lines, complete in the app and
 * fitted to one Telegram message by shortening every section on its own, so no line and no section can
 * push another one out. Pure.
 */

/** Longest line; a control line holds an old and a new value. */
const MAX_LINE = 260;
const MAX_CONTROL_LINE = 320;
/** Telegram takes 4096 characters; the title and the link come on top of this. */
const TELEGRAM_BODY = 3_700;
/** More lines than this never fit one Telegram message. */
const TELEGRAM_LINES = 40;
const CUT_NOTE = '\n\n(dipersingkat; pesan lengkapnya di Entaris, menu Notifikasi)';

export interface SummaryLine {
  text: string;
  /** When not every line fits, those with the lowest value stay. */
  keep: number;
}

export interface SummarySection {
  title: string;
  lines: readonly SummaryLine[];
  /** Lines in the app. */
  max: number;
  /** Lines that stay in a Telegram message while another section can still give way. */
  floor: number;
  /** Totals give way after every list of single calls. */
  totals?: boolean;
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 3)}...` : text);

const APP_LINES = 100;
/** Lines in the order they are read; the last (newest) ones stay. */
export const section = (title: string, lines: readonly string[]): SummarySection => ({
  title, max: APP_LINES, floor: 2, lines: lines.map((text, i) => ({ text: cut(text, MAX_LINE), keep: -i })),
});
/** Totals per person and kind: all of them in the app. */
export const totalsSection = (title: string, lines: readonly SummaryLine[]): SummarySection => ({
  title, max: Infinity, floor: 4, totals: true, lines: lines.map((l) => ({ ...l, text: cut(l.text, MAX_LINE) })),
});
export const controlSection = (title: string, lines: readonly SummaryLine[]): SummarySection => ({
  title, max: APP_LINES, floor: 8, lines: lines.map((l) => ({ ...l, text: cut(l.text, MAX_CONTROL_LINE) })),
});

function sectionText(s: SummarySection, shown: number): string {
  if (!s.lines.length) return '';
  const kept = new Set([...s.lines].sort((a, b) => a.keep - b.keep).slice(0, shown));
  const rest = s.lines.length - kept.size;
  const lines = s.lines.filter((l) => kept.has(l)).map((l) => `\n- ${l.text}`);
  return `\n\n${s.title} (${s.lines.length})${lines.join('')}${rest ? `\n- dan ${rest} lainnya` : ''}`;
}

const layout = (head: string, sections: readonly SummarySection[], shown: readonly number[]): string =>
  head + sections.map((s, i) => sectionText(s, shown[i])).join('');

/** The whole summary, for the app. */
export const appText = (head: string, sections: readonly SummarySection[]): string => layout(head, sections, sections.map((s) => s.max));

/** The same summary in one Telegram message: the longest section gives way first, totals last. */
export function telegramText(head: string, sections: readonly SummarySection[]): string {
  const whole = appText(head, sections);
  if (whole.length <= TELEGRAM_BODY) return whole;
  const floors: ((s: SummarySection) => number)[] = [(s) => (s.totals ? Infinity : s.floor), (s) => s.floor, () => 1];
  const fitted = floors.reduce<number[]>((start, floorOf) => {
    let shown = start;
    for (;;) {
      const spare = shown.map((n, i) => n - floorOf(sections[i]));
      const most = spare.indexOf(Math.max(...spare));
      if (spare[most] <= 0 || layout(head, sections, shown).length + CUT_NOTE.length <= TELEGRAM_BODY) return shown;
      shown = shown.map((n, i) => (i === most ? n - 1 : n));
    }
  }, sections.map((s) => Math.min(s.lines.length, TELEGRAM_LINES)));
  return layout(head, sections, fitted) + CUT_NOTE;
}
