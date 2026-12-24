/**
 * What a control call of an agent changed, for the daily summary (airaDailySummary.ts): the new value,
 * and the old one when the audit trail kept it. Pure. Values an agent typed freely (bank name, account
 * holder, reasons) are never repeated: an account number is shown as digits only.
 */
import { Prisma } from '@prisma/client';
import type { PostedFacts } from '../mcp/postedFacts';

/** What the audit trail kept of a call, as services/airaControlAudit.ts reads it. */
export interface AuditValues { oldValues: unknown; newValues: unknown }

/**
 * Longest text read from the audit trail. A longer one arrives cut, with letters of its hash behind it,
 * so a change past the cut still shows as a change.
 */
export const AUDIT_TEXT_MAX = 2_000;

/** The 10 bookkeeping controls of mcp/toolPolicy.ts CONTROL_TOOLS (airaControlTools.test.ts), and the edit of a payment request (its destination account, §0.5 D4). */
export const CONTROL_AUDIT_TOOLS: ReadonlySet<string> = new Set([
  'set_company_update', 'payreq_update', 'period_lock_set', 'fy_close', 'fy_reopen', 'sysacct_update', 'sysacct_sweep',
  'appr_rule_create', 'appr_rule_update', 'appr_rule_delete', 'coa_set_balance',
]);

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const NO_OLD = 'nilai lama tidak tercatat';
/** Target of the bank account on Invoices, the first thing a reader must see. */
export const BANK_TARGET = 'bank';

/** `YYYY-MM-DD` (or an ISO instant of UTC midnight) as "10 Mar" or "10 Mar 2633". */
export function dayText(day: unknown, withYear = false): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(typeof day === 'string' ? day : '');
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}${withYear ? ` ${m[1]}` : ''}` : '-';
}

export function rupiah(v: Prisma.Decimal.Value): string {
  return `Rp ${Number(new Prisma.Decimal(v).toFixed(2)).toLocaleString('id-ID')}`;
}

/** A code (account number, role, document type), without anything that could read as a sentence or a link: a dot stays only between digits. */
export const code = (v: unknown): string => String(v ?? '').replace(/[^\w./-]/g, '').replace(/(?<!\d)\.|\.(?!\d)/g, '').slice(0, 40) || '-';

/** A document number as the server writes them; anything else may be a text someone typed and is not repeated. */
export const docCode = (v: unknown): string => (typeof v === 'string' && /^(?=.*\d)[A-Za-z0-9/-]{1,40}$/.test(v) ? v : '-');

const amountText = (v: unknown): string => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? rupiah(v as string | number) : '-');

const plain = (v: unknown): string => (typeof v === 'string' ? v.normalize('NFKC') : '');
/** At least 6 digits with anything but a letter, line break, comma or semicolon between them. */
const ACCOUNT_NUMBER = /\d(?:[^\p{L}\p{N}\n,;]{0,5}\d){5,}/gu;
const MAX_NUMBERS = 3;
const MAX_DIGITS = 24;

/** Account numbers in a free text, separators dropped. */
export const accountNumbers = (v: unknown): string[] => (plain(v).match(ACCOUNT_NUMBER) ?? []).map((n) => n.replace(/\D/g, ''));
/** Every digit of a text, in any script. */
const digitsOf = (v: unknown): string => (plain(v).match(/\p{N}/gu) ?? []).join('');
/** Digits outside the account numbers. */
const looseDigits = (v: unknown): string => digitsOf(plain(v).replace(ACCOUNT_NUMBER, ' '));

/** The account numbers of a text, those missing in `other` first: a new one is never behind "lainnya". */
function numbersText(v: unknown, other?: unknown): string {
  const [all, known] = [accountNumbers(v), new Set(accountNumbers(other))];
  if (!all.length) return plain(v).trim() ? 'tanpa nomor yang dikenali' : 'kosong';
  const shown = [...all.filter((n) => !known.has(n)), ...all.filter((n) => known.has(n))].slice(0, MAX_NUMBERS);
  return `${shown.map((n) => (n.length > MAX_DIGITS ? `${n.slice(0, MAX_DIGITS)}...` : n)).join(', ')}${all.length > MAX_NUMBERS ? ` dan ${all.length - MAX_NUMBERS} lainnya` : ''}`;
}

const isLong = (v: unknown): boolean => typeof v === 'string' && v.length > AUDIT_TEXT_MAX;
/** What looks like a web address, an email address or an @name. */
const LINK = /:\/\/|www\.|@|[\p{L}\p{N}-]{3,}\.\p{L}{2,}|[\p{L}\p{N}-]+\.\p{L}{2,}\//iu;
const hasLink = (v: unknown): boolean => LINK.test(plain(v));

/** Old and new account number of a text; null when the text did not change. "Tetap" is said only when every digit is the same. */
function accountChange(before: unknown, now: unknown): string | null {
  if ((before ?? '') === (now ?? '')) return null;
  const same = digitsOf(before) === digitsOf(now) && accountNumbers(before).join() === accountNumbers(now).join();
  if (same && accountNumbers(now).length && !isLong(before) && !isLong(now)) return `keterangannya diubah, nomornya tetap (${numbersText(now)})`;
  const [from, to] = [numbersText(before, now), numbersText(now, before)];
  if (from === to) return 'teks rekening diubah';
  return `${from} menjadi ${to}${looseDigits(before) === looseDigits(now) ? '' : ', ada angka lain yang berubah'}`;
}

/** End of a line about a changed text: what the digits do not tell, and where to read it. Nothing for an emptied text. */
function checkNote(now: unknown, where: string, more: readonly string[] = []): string {
  const notes = [...more, ...(isLong(now) ? ['teksnya sangat panjang'] : []), ...(hasLink(now) ? ['memuat alamat atau tautan'] : [])];
  return [...notes, ...(notes.length || plain(now).trim() ? [`periksa teksnya di ${where}`] : [])].map((t) => `, ${t}`).join('');
}

const SETTING_NAMES: Readonly<Record<string, string>> = {
  phone: 'telepon', email: 'email', taxId: 'NPWP', fiscalYearStartMonth: 'awal tahun buku',
  defaultLanguage: 'bahasa', smallBalanceLimit: 'batas tutup sisa', logoUrl: 'logo', logoUrlDark: 'logo gelap',
};
const invoiceOf = (row: Rec, side: 'sales' | 'purchase'): Rec => rec(rec(row.invoiceSettings)[side]);
const labelsOf = (row: Rec, side: 'sales' | 'purchase'): unknown => { const v = invoiceOf(row, side).signatureLabels; return Array.isArray(v) ? v.join('\n') : v; };
/** Free text printed on documents: a payment instruction in it reaches Customers as the bank account does. */
const PRINTED_TEXTS: readonly { label: string; read: (row: Rec) => unknown; ofInvoice?: true }[] = [
  { label: 'nama', read: (r) => r.companyName },
  { label: 'alamat', read: (r) => r.address },
  { label: 'catatan kaki Invoice penjualan', read: (r) => invoiceOf(r, 'sales').footerNote, ofInvoice: true },
  { label: 'kolom tanda tangan Invoice penjualan', read: (r) => labelsOf(r, 'sales'), ofInvoice: true },
  { label: 'catatan kaki Invoice pembelian', read: (r) => invoiceOf(r, 'purchase').footerNote, ofInvoice: true },
  { label: 'kolom tanda tangan Invoice pembelian', read: (r) => labelsOf(r, 'purchase'), ofInvoice: true },
];
/** This many digits outside a recognised number may still be one, written in pieces. */
const LOOSE_DIGITS = 8;

export interface ControlLine {
  /** Place in the list. */
  rank: number;
  /** What was changed: later lines of the same target replace the value of earlier ones. */
  target: string;
  text: string;
}
const UNKNOWN = 'nilainya tidak tercatat di jejak audit';

/** The account number a changed printed text carries, or null. */
function printedNumber(now: unknown): string | null {
  if (accountNumbers(now).length) return `memuat nomor ${numbersText(now)}`;
  return digitsOf(now).length >= LOOSE_DIGITS ? 'memuat angka' : null;
}

/** A changed printed text. One with a number or a link stands beside the bank account, another text of the Invoice before the general settings. */
function printedLine(label: string, now: unknown, hasOld: boolean): ControlLine {
  const number = printedNumber(now);
  const change = !hasOld ? '' : plain(now).trim() ? ' diubah' : ' dikosongkan';
  const content = number ? `${hasOld ? ',' : ''} ${number}` : '';
  return {
    rank: number || hasLink(now) || isLong(now) ? 0 : 6, target: label,
    text: `${label} di pengaturan perusahaan${change}${content}${hasOld ? '' : ` (${NO_OLD})`}${checkNote(now, 'Pengaturan')}`,
  };
}

function companyLines(audit: AuditValues | undefined): ControlLine[] {
  const bankLine = (text: string): ControlLine => ({ rank: 0, target: BANK_TARGET, text: `rekening bank di Invoice: ${text}` });
  if (!audit) return [bankLine(UNKNOWN)];
  const hasOld = !!audit.oldValues;
  const [before, now] = [rec(audit.oldValues), rec(audit.newValues)];
  const [oldBank, newBank] = [invoiceOf(before, 'sales').bankAccounts, invoiceOf(now, 'sales').bankAccounts];
  const bank = hasOld ? accountChange(oldBank, newBank) : `${numbersText(newBank)} (${NO_OLD})`;
  const printed = PRINTED_TEXTS.filter(({ read }) => String(read(before) ?? '') !== String(read(now) ?? ''))
    .map(({ label, read, ofInvoice }) => ({ label, ofInvoice, line: printedLine(label, read(now), hasOld) }));
  // A name or address without a number or a link is only named.
  const onlyNamed = printed.filter((p) => !p.ofInvoice && p.line.rank > 0);
  const shown = (side: 'sales' | 'purchase') => (invoiceOf(before, side).showSignature !== false) === (invoiceOf(now, side).showSignature !== false);
  const changed = hasOld ? [
    ...onlyNamed.map((p) => p.label),
    ...Object.keys(SETTING_NAMES).filter((k) => String(before[k] ?? '') !== String(now[k] ?? '')).map((k) => SETTING_NAMES[k]),
    ...(shown('sales') && shown('purchase') ? [] : ['tampilan tanda tangan Invoice']),
  ] : [];
  const lines: ControlLine[] = [
    ...(bank ? [bankLine(`${bank}${checkNote(newBank, 'Pengaturan')}`)] : []),
    ...printed.filter((p) => !onlyNamed.includes(p)).map((p) => p.line),
    ...(changed.length ? [{ rank: 7, target: 'company', text: `pengaturan perusahaan diubah: ${changed.join(', ')}` }] : []),
  ];
  return lines.length ? lines : [{ rank: 7, target: 'company', text: 'pengaturan perusahaan disimpan, rekening bank di Invoice tetap' }];
}

/** Destination account of a payment request; empty when the edit kept it. */
function requestAccountLines(audit: AuditValues | undefined, facts: PostedFacts): ControlLine[] {
  const line = (text: string): ControlLine[] => [{ rank: 1, target: facts.docId ?? '', text: `rekening tujuan pengajuan dana ${docCode(facts.docNumber)}: ${text}` }];
  if (!audit) return line(UNKNOWN);
  const [before, now] = [rec(audit.oldValues), rec(audit.newValues)];
  const names = `${now.bankName ?? ''}\n${now.bankAccountHolder ?? ''}`;
  const note = checkNote(now.bankAccountNo, 'pengajuannya', [
    ...(digitsOf(names).length >= LOOSE_DIGITS || accountNumbers(names).length ? ['ada angka di nama bank atau pemilik'] : []),
    ...(hasLink(names) ? ['ada alamat atau tautan di nama bank atau pemilik'] : []),
  ]);
  if (!audit.oldValues) return line(`${numbersText(now.bankAccountNo)} (${NO_OLD})${note}`);
  const number = accountChange(before.bankAccountNo, now.bankAccountNo);
  if (number) return line(`${number}${note}`);
  const renamed = ['bankName', 'bankAccountHolder'].some((k) => (before[k] ?? '') !== (now[k] ?? ''));
  return renamed ? line(`nama bank atau pemilik diubah, nomornya tetap (${numbersText(now.bankAccountNo)})${note}`) : [];
}

const ruleText = (rule: Rec): string => `${code(rule.documentType)} mulai ${amountText(rule.minAmount)} diputus ${code(rule.requiredRole)}${rule.isActive === false ? ', tidak aktif' : ''}`;
const lockText = (day: unknown): string => (day ? `s.d. ${dayText(day, true)}` : 'terbuka');

/** What a control call changed; empty when it changed no control (an edit that kept the account). */
export function controlLines(tool: string, audit: AuditValues | undefined, facts: PostedFacts): ControlLine[] {
  if (tool === 'set_company_update') return companyLines(audit);
  if (tool === 'payreq_update') return requestAccountLines(audit, facts);
  const line = bookControl(tool, audit, facts);
  return line ? [line] : [];
}

function bookControl(tool: string, audit: AuditValues | undefined, facts: PostedFacts): ControlLine | null {
  const [before, now] = [rec(audit?.oldValues), rec(audit?.newValues)];
  switch (tool) {
    case 'period_lock_set': {
      const line = (text: string): ControlLine => ({ rank: 2, target: 'lock', text });
      if (!audit) return line(`kunci periode, ${UNKNOWN}`);
      if (now.changed === false) return line(`kunci periode tidak berubah (${lockText(now.lockDate)})`);
      return line(`kunci periode: ${lockText(now.previousLockDate)} menjadi ${lockText(now.lockDate)}`);
    }
    case 'fy_close':
    case 'fy_reopen': {
      const year = audit ? `${dayText(now.startDate, true)} s.d. ${dayText(now.endDate, true)}` : UNKNOWN;
      return { rank: 3, target: year, text: `tahun buku ${tool === 'fy_close' ? 'ditutup' : 'dibuka kembali'}: ${year}` };
    }
    case 'sysacct_update': {
      const mapped = list(now.updated).map((m) => `${code(m.role)} ke ${code(m.accountNumber)}`);
      return { rank: 4, target: `map ${mapped.join()}`, text: `akun sistem: ${audit ? `${mapped.join(', ') || 'dikosongkan'} (${NO_OLD})` : UNKNOWN}` };
    }
    case 'sysacct_sweep': {
      const moved = list(now.transfers).map((t) => `${code(t.role)} ${amountText(t.amount)}`);
      return { rank: 4, target: 'sweep', text: `sisa saldo akun lama dipindahkan: ${audit ? moved.join(', ') || 'tidak ada sisa' : UNKNOWN}` };
    }
    case 'appr_rule_create': return { rank: 5, target: String(now.id ?? ''), text: `aturan persetujuan dibuat: ${audit ? ruleText(now) : UNKNOWN}` };
    case 'appr_rule_update': return { rank: 5, target: String(now.id ?? ''), text: `aturan persetujuan diubah: ${audit ? `${ruleText(now)} (${NO_OLD})` : UNKNOWN}` };
    case 'appr_rule_delete': return { rank: 5, target: facts.docId ?? '', text: `aturan persetujuan dihapus (${NO_OLD})` };
    case 'coa_set_balance': {
      const account = rec(now.account);
      const opening = facts.docNumber ? `, jurnal ${docCode(facts.docNumber)}` : '';
      const saldo = `${audit?.oldValues ? `${amountText(before.balance)} ` : ''}menjadi ${amountText(account.balance)}${audit?.oldValues ? '' : ` (${NO_OLD})`}`;
      return { rank: 6, target: String(account.id ?? ''), text: audit ? `saldo awal akun ${code(account.accountNumber)}: saldo ${saldo}${opening}` : `saldo awal, ${UNKNOWN}` };
    }
    default: return null;
  }
}
