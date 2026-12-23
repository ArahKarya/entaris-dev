/**
 * What a control call of an agent changed, for the daily summary (airaDailySummary.ts): the new value,
 * and the old one when the audit trail kept it. Pure. Values an agent typed freely (bank name, account
 * holder, reasons) are never repeated: an account number is shown as digits only.
 */
import { Prisma } from '@prisma/client';
import type { PostedFacts } from '../mcp/postedFacts';

export interface AuditValues { oldValues: Prisma.JsonValue; newValues: Prisma.JsonValue }

/** The 10 bookkeeping controls of §2.2, and the edit of a payment request (its destination account, §0.5 D4). */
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

/** A code or document number, without anything that could read as a sentence or a link. */
export const code = (v: unknown): string => String(v ?? '').replace(/[^\w./-]/g, '').slice(0, 40) || '-';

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

/** Old and new account number of a text; null when the text did not change. "Tetap" is said only when every digit is the same. */
function accountChange(before: unknown, now: unknown, where: string): string | null {
  if ((before ?? '') === (now ?? '')) return null;
  const same = digitsOf(before) === digitsOf(now) && accountNumbers(before).join() === accountNumbers(now).join();
  if (same && accountNumbers(now).length) return `keterangannya diubah, nomornya tetap (${numbersText(now)})`;
  const [from, to] = [numbersText(before, now), numbersText(now, before)];
  if (from === to) return `teks rekening diubah, periksa di ${where}`;
  return `${from} menjadi ${to}${looseDigits(before) === looseDigits(now) ? '' : `, ada angka lain yang berubah, periksa di ${where}`}`;
}

const SETTING_NAMES: Readonly<Record<string, string>> = {
  phone: 'telepon', email: 'email', taxId: 'NPWP', fiscalYearStartMonth: 'awal tahun buku',
  defaultLanguage: 'bahasa', smallBalanceLimit: 'batas tutup sisa', logoUrl: 'logo', logoUrlDark: 'logo gelap',
};
const invoiceOf = (row: Rec, side: 'sales' | 'purchase'): Rec => rec(rec(row.invoiceSettings)[side]);
const labelsOf = (row: Rec, side: 'sales' | 'purchase'): string => { const v = invoiceOf(row, side).signatureLabels; return Array.isArray(v) ? v.join('\n') : ''; };
/** Free text printed on documents: an account number in it reaches Customers as the bank account does. */
const PRINTED_TEXTS: readonly [label: string, read: (row: Rec) => unknown][] = [
  ['nama', (r) => r.companyName],
  ['alamat', (r) => r.address],
  ['catatan kaki Invoice penjualan', (r) => invoiceOf(r, 'sales').footerNote],
  ['kolom tanda tangan Invoice penjualan', (r) => labelsOf(r, 'sales')],
  ['catatan kaki Invoice pembelian', (r) => invoiceOf(r, 'purchase').footerNote],
  ['kolom tanda tangan Invoice pembelian', (r) => labelsOf(r, 'purchase')],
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
  return digitsOf(now).length >= LOOSE_DIGITS ? 'memuat angka, periksa di Pengaturan' : null;
}

function companyLines(audit: AuditValues | undefined): ControlLine[] {
  const bankLine = (text: string): ControlLine => ({ rank: 0, target: BANK_TARGET, text: `rekening bank di Invoice: ${text}` });
  if (!audit) return [bankLine(UNKNOWN)];
  const hasOld = !!audit.oldValues;
  const [before, now] = [rec(audit.oldValues), rec(audit.newValues)];
  const [oldBank, newBank] = [invoiceOf(before, 'sales').bankAccounts, invoiceOf(now, 'sales').bankAccounts];
  const bank = hasOld ? accountChange(oldBank, newBank, 'Pengaturan') : `${numbersText(newBank)} (${NO_OLD})`;
  const printed = PRINTED_TEXTS.filter(([, read]) => String(read(before) ?? '') !== String(read(now) ?? '')).map(([label, read]) => ({ label, number: printedNumber(read(now)) }));
  const shown = (side: 'sales' | 'purchase') => (invoiceOf(before, side).showSignature !== false) === (invoiceOf(now, side).showSignature !== false);
  const changed = hasOld ? [
    ...printed.filter((p) => !p.number).map((p) => p.label),
    ...Object.keys(SETTING_NAMES).filter((k) => String(before[k] ?? '') !== String(now[k] ?? '')).map((k) => SETTING_NAMES[k]),
    ...(shown('sales') && shown('purchase') ? [] : ['tampilan tanda tangan Invoice']),
  ] : [];
  const lines: ControlLine[] = [
    ...(bank ? [bankLine(bank)] : []),
    ...printed.filter((p) => p.number).map((p) => ({ rank: 0, target: p.label, text: `${p.label} di pengaturan perusahaan ${hasOld ? `diubah, ${p.number}` : `${p.number} (${NO_OLD})`}` })),
    ...(changed.length ? [{ rank: 7, target: 'company', text: `pengaturan perusahaan diubah: ${changed.join(', ')}` }] : []),
  ];
  return lines.length ? lines : [{ rank: 7, target: 'company', text: 'pengaturan perusahaan disimpan, rekening bank di Invoice tetap' }];
}

/** Destination account of a payment request; empty when the edit kept it. */
function requestAccountLines(audit: AuditValues | undefined, facts: PostedFacts): ControlLine[] {
  const line = (text: string): ControlLine[] => [{ rank: 1, target: facts.docId ?? '', text: `rekening tujuan pengajuan dana ${code(facts.docNumber)}: ${text}` }];
  if (!audit) return line(UNKNOWN);
  const [before, now] = [rec(audit.oldValues), rec(audit.newValues)];
  const names = `${now.bankName ?? ''}\n${now.bankAccountHolder ?? ''}`;
  const hint = digitsOf(names).length >= LOOSE_DIGITS || accountNumbers(names).length ? ', ada angka di nama bank atau pemilik, periksa di pengajuannya' : '';
  if (!audit.oldValues) return line(`${numbersText(now.bankAccountNo)} (${NO_OLD})${hint}`);
  const number = accountChange(before.bankAccountNo, now.bankAccountNo, 'pengajuannya');
  if (number) return line(`${number}${hint}`);
  const renamed = ['bankName', 'bankAccountHolder'].some((k) => (before[k] ?? '') !== (now[k] ?? ''));
  return renamed ? line(`nama bank atau pemilik diubah, nomornya tetap (${numbersText(now.bankAccountNo)})${hint}`) : [];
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
      const opening = facts.docNumber ? `, jurnal ${code(facts.docNumber)}` : '';
      const saldo = `${audit?.oldValues ? `${amountText(before.balance)} ` : ''}menjadi ${amountText(account.balance)}${audit?.oldValues ? '' : ` (${NO_OLD})`}`;
      return { rank: 6, target: String(account.id ?? ''), text: audit ? `saldo awal akun ${code(account.accountNumber)}: saldo ${saldo}${opening}` : `saldo awal, ${UNKNOWN}` };
    }
    default: return null;
  }
}
