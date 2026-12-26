/**
 * Parse pasted rows (copied from Excel = tab separated) or a CSV file into
 * cash book rows with the columns tanggal, keterangan, masuk, keluar
 * (synonyms: debit = masuk, kredit/credit = keluar; Indonesian and English names). Amount/date strings are passed
 * through as typed; the server normalises them ("1.250.000,50", "05/10/2026").
 */
import i18n from '@/i18n';
import { CB_ROW_LIMIT } from './cash-book';
import { amountProblem, isReadableDate } from './cash-book-input';

export interface ParsedRow {
  /** 1-based line number in the source text (header included). */
  line: number;
  date: string;
  description: string;
  masuk: string;
  keluar: string;
  /** Problem that blocks creating the draft, if any. */
  error: string | null;
}

export interface ParseResult {
  rows: ParsedRow[];
  /** Problems not tied to one row (empty input, missing columns, too many rows). */
  problems: string[];
  hasHeader: boolean;
}

const HEADER_SYNONYMS = {
  date: ['tanggal', 'tgl', 'date'],
  description: ['keterangan', 'uraian', 'deskripsi', 'description', 'ket'],
  masuk: ['masuk', 'debit', 'kas masuk', 'penerimaan', 'in', 'cash in', 'money in', 'received', 'receipts'],
  keluar: ['keluar', 'kredit', 'kas keluar', 'pengeluaran', 'out', 'cash out', 'money out', 'credit', 'paid', 'payments'],
} as const;

type Field = keyof typeof HEADER_SYNONYMS;

function detectDelimiter(text: string): string {
  const firstLines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 5).join('\n');
  if (firstLines.includes('\t')) return '\t';
  const semi = (firstLines.match(/;/g) ?? []).length;
  const comma = (firstLines.match(/,/g) ?? []).length;
  return semi >= comma && semi > 0 ? ';' : ',';
}

/** Minimal RFC-4180 style tokenizer (quotes, doubled quotes, newlines in quotes). */
export function tokenize(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, ' ');

function mapHeader(cells: string[]): Partial<Record<Field, number>> | null {
  const found: Partial<Record<Field, number>> = {};
  cells.forEach((c, i) => {
    const n = norm(c);
    for (const field of Object.keys(HEADER_SYNONYMS) as Field[]) {
      if (found[field] === undefined && (HEADER_SYNONYMS[field] as readonly string[]).includes(n)) found[field] = i;
    }
  });
  return found.description !== undefined && (found.masuk !== undefined || found.keluar !== undefined) ? found : null;
}

/** "" / "-" / "0" / "0,00" all mean "no amount". */
export const isBlankAmount = (s: string): boolean => /^[\s\-–.,0]*$/.test(s);

/** What stops this row, in the order of the columns; the server refuses the same. */
function rowProblem({ date, description, masuk, keluar }: Pick<ParsedRow, Field>): string | null {
  if (date && !isReadableDate(date)) return i18n.t('finance:cashBookParse.row.badDate', { date });
  if (!description) return i18n.t('finance:cashBookParse.row.noDescription');
  if (isBlankAmount(masuk) && isBlankAmount(keluar)) return i18n.t('finance:cashBookParse.row.noAmount');
  if (!isBlankAmount(masuk) && !isBlankAmount(keluar)) return i18n.t('finance:cashBookParse.row.bothAmounts');
  const amount = isBlankAmount(masuk) ? keluar : masuk;
  const problem = amountProblem(amount);
  return problem && i18n.t(`finance:cashBookParse.row.${problem === 'negative' ? 'negativeAmount' : 'badAmount'}`, { amount });
}

export function parseCashBookText(text: string): ParseResult {
  const input = text.trim();
  if (!input) return { rows: [], problems: [i18n.t('finance:cashBookParse.noInput')], hasHeader: false };
  const table = tokenize(input, detectDelimiter(input));
  if (table.length === 0) return { rows: [], problems: [i18n.t('finance:cashBookParse.empty')], hasHeader: false };

  const header = mapHeader(table[0]);
  const cols: Record<Field, number> = header
    ? { date: header.date ?? -1, description: header.description ?? 1, masuk: header.masuk ?? -1, keluar: header.keluar ?? -1 }
    : { date: 0, description: 1, masuk: 2, keluar: 3 };
  const body = header ? table.slice(1) : table;
  const problems: string[] = [];
  if (!header && table[0].length < 3) problems.push(i18n.t('finance:cashBookParse.unknownColumns'));

  const cell = (r: string[], i: number): string => (i >= 0 ? (r[i] ?? '').trim() : '');
  const rows: ParsedRow[] = body.map((r, i) => {
    const line = i + 1 + (header ? 1 : 0);
    const description = cell(r, cols.description);
    const masuk = cell(r, cols.masuk);
    const keluar = cell(r, cols.keluar);
    const date = cell(r, cols.date);
    const error = rowProblem({ date, description, masuk, keluar });
    return { line, date, description, masuk: isBlankAmount(masuk) ? '' : masuk, keluar: isBlankAmount(keluar) ? '' : keluar, error };
  });
  if (rows.length === 0) problems.push(i18n.t('finance:cashBookParse.noRows'));
  if (rows.length > CB_ROW_LIMIT) problems.push(i18n.t('finance:cashBookParse.tooMany', { max: CB_ROW_LIMIT, count: rows.length }));
  return { rows, problems, hasHeader: !!header };
}

/** Rows as the create endpoint expects them. */
export function toCreateRows(rows: readonly ParsedRow[]): Array<Record<string, string>> {
  return rows.map((r) => ({
    ...(r.date ? { date: r.date } : {}),
    description: r.description,
    ...(r.masuk ? { masuk: r.masuk } : {}),
    ...(r.keluar ? { keluar: r.keluar } : {}),
  }));
}

/** A row error of the server ("Baris 1: …") with the row number the preview shows; its rows start after the header. */
export function withPreviewLine(message: string, rows: readonly Pick<ParsedRow, 'line'>[]): string {
  return message.replace(/^((?:Baris|Row|Line) )(\d+)(?=:)/, (all, word: string, n: string) => {
    const row = rows[Number(n) - 1];
    return row ? `${word}${row.line}` : all;
  });
}

export const hasBlockingProblems = (res: ParseResult): boolean => res.problems.length > 0 || res.rows.length === 0 || res.rows.some((r) => r.error);
