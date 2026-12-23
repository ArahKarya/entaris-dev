/**
 * One line per control an agent changed, for the daily summary (airaDailySummary.ts): the new value,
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

/** Account numbers in a free text: runs of at least 6 digits, separators dropped. */
export const accountNumbers = (v: unknown): string[] => (typeof v === 'string' ? (v.match(/\d(?:[ .-]?\d){5,}/g) ?? []).map((n) => n.replace(/\D/g, '')) : []);
const numbersText = (v: unknown): string => accountNumbers(v).slice(0, 4).join(', ') || (typeof v === 'string' && v.trim() ? 'tanpa nomor yang dikenali' : 'kosong');

/** Old and new account number of a text field; null when it did not change. */
function accountChange(audit: AuditValues | undefined, read: (row: Rec) => unknown): string | null {
  if (!audit) return 'nilainya tidak tercatat di jejak audit';
  const now = read(rec(audit.newValues));
  if (!audit.oldValues) return `${numbersText(now)} (${NO_OLD})`;
  const before = read(rec(audit.oldValues));
  if ((before ?? '') === (now ?? '')) return null;
  return numbersText(before) === numbersText(now) ? `keterangannya diubah, nomornya tetap (${numbersText(now)})` : `${numbersText(before)} menjadi ${numbersText(now)}`;
}

const SETTING_NAMES: Readonly<Record<string, string>> = {
  companyName: 'nama', address: 'alamat', phone: 'telepon', email: 'email', taxId: 'NPWP', fiscalYearStartMonth: 'awal tahun buku',
  defaultLanguage: 'bahasa', smallBalanceLimit: 'batas tutup sisa', logoUrl: 'logo', logoUrlDark: 'logo gelap',
};

function companyText(audit: AuditValues | undefined): { rank: number; text: string } {
  const bank = accountChange(audit, (row) => rec(rec(row.invoiceSettings).sales).bankAccounts);
  const [before, now] = [rec(audit?.oldValues), rec(audit?.newValues)];
  const changed = audit?.oldValues ? Object.keys(SETTING_NAMES).filter((k) => String(before[k] ?? '') !== String(now[k] ?? '')).map((k) => SETTING_NAMES[k]) : [];
  const rest = changed.length ? `pengaturan perusahaan diubah: ${changed.join(', ')}` : null;
  if (bank) return { rank: 0, text: [`rekening bank di Invoice: ${bank}`, rest].filter(Boolean).join('; ') };
  return { rank: 7, text: rest ?? 'pengaturan perusahaan disimpan, rekening bank di Invoice tetap' };
}

const ruleText = (rule: Rec): string => `${code(rule.documentType)} mulai ${amountText(rule.minAmount)} diputus ${code(rule.requiredRole)}${rule.isActive === false ? ', tidak aktif' : ''}`;
const lockText = (day: unknown): string => (day ? `s.d. ${dayText(day, true)}` : 'terbuka');

/** Text and place in the list; null when the call changed no control (an edit that kept the account). */
export function controlText(tool: string, audit: AuditValues | undefined, facts: PostedFacts): { rank: number; text: string } | null {
  const [before, now] = [rec(audit?.oldValues), rec(audit?.newValues)];
  const unknown = 'nilainya tidak tercatat di jejak audit';
  switch (tool) {
    case 'set_company_update': return companyText(audit);
    case 'payreq_update': {
      const account = accountChange(audit, (row) => [row.bankName, row.bankAccountHolder, row.bankAccountNo].filter(Boolean).join(' | '));
      return account === null ? null : { rank: 1, text: `rekening tujuan pengajuan dana ${code(facts.docNumber)}: ${account}` };
    }
    case 'period_lock_set': {
      if (!audit) return { rank: 2, text: `kunci periode, ${unknown}` };
      if (now.changed === false) return { rank: 2, text: `kunci periode tidak berubah (${lockText(now.lockDate)})` };
      return { rank: 2, text: `kunci periode: ${lockText(now.previousLockDate)} menjadi ${lockText(now.lockDate)}` };
    }
    case 'fy_close':
    case 'fy_reopen': {
      const year = audit ? `${dayText(now.startDate, true)} s.d. ${dayText(now.endDate, true)}` : unknown;
      return { rank: 3, text: `tahun buku ${tool === 'fy_close' ? 'ditutup' : 'dibuka kembali'}: ${year}` };
    }
    case 'sysacct_update': {
      const mapped = list(now.updated).map((m) => `${code(m.role)} ke ${code(m.accountNumber)}`);
      return { rank: 4, text: `akun sistem: ${audit ? `${mapped.join(', ') || 'dikosongkan'} (${NO_OLD})` : unknown}` };
    }
    case 'sysacct_sweep': {
      const moved = list(now.transfers).map((t) => `${code(t.role)} ${amountText(t.amount)}`);
      return { rank: 4, text: `sisa saldo akun lama dipindahkan: ${audit ? moved.join(', ') || 'tidak ada sisa' : unknown}` };
    }
    case 'appr_rule_create': return { rank: 5, text: `aturan persetujuan dibuat: ${audit ? ruleText(now) : unknown}` };
    case 'appr_rule_update': return { rank: 5, text: `aturan persetujuan diubah: ${audit ? `${ruleText(now)} (${NO_OLD})` : unknown}` };
    case 'appr_rule_delete': return { rank: 5, text: `aturan persetujuan dihapus (${NO_OLD})` };
    case 'coa_set_balance': {
      const account = rec(now.account);
      const opening = facts.docNumber ? `, jurnal ${code(facts.docNumber)}` : '';
      const saldo = `${audit?.oldValues ? `${amountText(before.balance)} ` : ''}menjadi ${amountText(account.balance)}${audit?.oldValues ? '' : ` (${NO_OLD})`}`;
      return { rank: 6, text: audit ? `saldo awal akun ${code(account.accountNumber)}: saldo ${saldo}${opening}` : `saldo awal, ${unknown}` };
    }
    default: return null;
  }
}
