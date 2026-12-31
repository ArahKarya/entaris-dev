/**
 * The summary of a data repair request (repair_approvals.summary) as Jejak Audit > Perbaikan Data shows it: in the
 * reader's language and in the tense of the request's status. The stored text stays as the script wrote it; it is
 * read back here (scripts/repair/lib/approvalRequest.ts, plainApproval.ts, services/closeBaselineAccept.ts,
 * prisma/pre-upgrade/lib/importApprovals.mjs). A summary of another shape goes through translateMessage.
 */
import { translateMessage } from '../i18n/translateMessage';
import type { Language } from '../utils/language';

type Tense = 'waiting' | 'done' | 'dropped';

/** Pending or Approved will still write; Used wrote; Rejected, Revoked and Expired never will. */
export function tenseOf(status: string): Tense {
  if (status === 'Used') return 'done';
  if (status === 'Pending' || status === 'Approved') return 'waiting';
  return 'dropped';
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

function rowsText(rows: number, skipped: number, tense: Tense, lang: Language): string {
  if (lang === 'en') {
    const verb = { waiting: 'will be written', done: 'written', dropped: 'not written' }[tense];
    return `${plural(rows, 'row', 'rows')} ${verb}${skipped > 0 ? `, ${skipped} skipped` : ''}`;
  }
  const verb = { waiting: 'akan ditulis', done: 'ditulis', dropped: 'tidak ditulis' }[tense];
  return `${rows} baris ${verb}${skipped > 0 ? `, ${skipped} dilewati` : ''}`;
}

interface Reading {
  pattern: RegExp;
  text: (m: RegExpExecArray, tense: Tense, lang: Language) => string;
}

const READINGS: readonly Reading[] = [
  {
    // "2 baris ditulis" (written before 5.0.0 while still waiting) and "2 baris akan ditulis, 1 dilewati"
    pattern: /^(\d+) baris (?:akan )?ditulis(?:, (\d+) dilewati)?$/,
    text: (m, tense, lang) => rowsText(Number(m[1]), Number(m[2] ?? 0), tense, lang),
  },
  {
    pattern: /^Batalkan run (\S+) \(memo (.*)\)$/,
    text: (m, _tense, lang) => (lang === 'en' ? `Undo run ${m[1]} (memo ${m[2]})` : m[0]),
  },
  {
    pattern: /^Tutup run (\S+) apa adanya \(memo (.*)\)$/,
    text: (m, _tense, lang) => (lang === 'en' ? `Close run ${m[1]} as it is (memo ${m[2]})` : m[0]),
  },
  {
    pattern: /^(\d+) selisih diterima$/,
    text: (m, _tense, lang) => (lang === 'en' ? `${plural(Number(m[1]), 'difference', 'differences')} accepted` : m[0]),
  },
  {
    pattern: /^(\d+) barang dicatat di Gudang Selisih sebelum upgrade, tanpa jurnal\. Memo disetujui (.*)\.$/,
    text: (m, _tense, lang) => (lang === 'en'
      ? `${plural(Number(m[1]), 'item', 'items')} recorded in the warehouse Gudang Selisih before the upgrade, without a journal. Memo approved by ${m[2]}.`
      : m[0]),
  },
];

export function repairSummaryText(summary: string | null, status: string, lang: Language | null): string | null {
  if (summary === null) return null;
  const language: Language = lang ?? 'id';
  for (const { pattern, text } of READINGS) {
    const m = pattern.exec(summary);
    if (m) return text(m, tenseOf(status), language);
  }
  return translateMessage(summary, language);
}

/** The request as the reader sees it: only `summary` changes. */
export const withReadableSummary = <T extends { summary: string | null; status: string }>(row: T, lang: Language | null): T =>
  ({ ...row, summary: repairSummaryText(row.summary, row.status, lang) });
