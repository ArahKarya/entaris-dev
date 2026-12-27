/** What the server says about an AIRA request that waits (server: mcp/requestSummary.ts), and its labels. */

import i18n from '@/i18n';
import { formatDate, formatRupiah } from '@/lib/format';
import type approvalsId from '@/locales/id/approvals.json';

export type AmountState = 'rupiah' | 'tanpa_nilai' | 'tidak_diketahui';

export interface AiSummaryLine {
  nama?: string;
  pihak?: string;
  tanggal?: string;
  qty?: string;
  satuan?: string;
  gudang?: string;
  akun?: string;
  harga?: string;
  jumlah?: string;
  arah?: Direction;
  /** Written by whoever filled in the line, never by Entaris. */
  teks?: string;
}

export interface AiRequestSummary {
  judul: string;
  pihak?: string;
  tanggal?: string;
  baris: AiSummaryLine[];
  barisLain?: number;
  total?: string;
  rincian?: { kode: PartCode; jumlah: string }[];
  efekStok?: 'masuk' | 'keluar';
  akun?: { akun: string; arah: 'masuk' | 'keluar' }[];
  rujukan?: { jenis: string; nomor: string; jumlah?: string }[];
  rekeningTujuan?: string;
  /** The account as typed, when it is not only digits. */
  rekeningKetikan?: string;
  penerima?: string;
  lampiran?: number;
  kolom?: { nama: string; nilai: string }[];
  peringatan: { code: string; message: string }[];
  teksAgen: { kolom: string; isi: string }[];
}

type Texts = (typeof approvalsId)['aiTool'];
type Direction = keyof Texts['direction'];
type PartCode = keyof Texts['part'];

/** `aiTool.<group>.<key>`, or `fallback` for a key that is newer than this screen. */
function labelOr(group: 'warning' | 'reference' | 'field' | 'value', key: string, fallback: string): string {
  const path = `approvals:aiTool.${group}.${key}`;
  return /^[\w ()]+$/.test(key) && i18n.exists(path) ? i18n.t(path as 'approvals:aiTool.warning.saldo_awal') : fallback;
}

export const warningText = ({ code, message }: { code: string; message: string }): string => labelOr('warning', code, message);
export const referenceLabel = (kind: string): string => labelOr('reference', kind, kind);
export const fieldLabel = (name: string): string => labelOr('field', name, name);
export const fieldValue = (value: string): string => labelOr('value', value, /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatDate(value) : value);

/** Arguments past the ones shown are only counted (server: requestSummary.ts unknownArgs); any other text is the agent's own. */
export function agentText({ kolom, isi }: { kolom: string; isi: string }): string {
  const count = kolom === 'argumen lain' && /^(\d+) lagi$/.exec(isi)?.[1];
  return count ? i18n.t('approvals:aiTool.moreArguments', { count: Number(count) }) : isi;
}

/** Rupiah with its cents, when it has any: an approver never reads a rounded value. */
export const exactRupiah = (value: string): string => formatRupiah(value, { decimals: Number.isInteger(Number(value)) ? 0 : 2 });

const PAYMENT_REQUEST_TOOLS: ReadonlySet<string> = new Set(['payreq_pay', 'payreq_approve', 'payreq_settlement_approve']);

/** Page of the record a request only points at, where its attachments and full content are. */
export function sourcePath(tool: string | undefined, args: Record<string, unknown>): { to: string; key: 'paymentRequest' | 'cashBookDraft' | 'stockCountDraft' } | null {
  if (typeof args.id !== 'string' || !args.id) return null;
  const id = encodeURIComponent(args.id);
  if (tool && PAYMENT_REQUEST_TOOLS.has(tool)) return { to: `/payment-requests/${id}`, key: 'paymentRequest' };
  if (tool?.startsWith('opn_draft_')) return { to: `/stock-opname?tab=drafts&draft=${id}`, key: 'stockCountDraft' };
  return tool === 'kas_draft_posting' ? { to: `/cash-book-drafts/${id}`, key: 'cashBookDraft' } : null;
}
