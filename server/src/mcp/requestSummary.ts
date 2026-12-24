// What an approver reads about an AIRA request that waits for a decision (plan step 13 §2.3): title, value
// and lines from Entaris itself, and apart from them what the agent wrote. A call that runs at once never
// gets here. The families that can be summarised are in requestFamilies.ts; anything else is
// `tidak_diketahui`, which the approver is told and which takes the buttons out of Telegram.

import { Prisma, type ApprovalRequest } from '@prisma/client';
import type { ToolDef, ToolParam } from '../ai/types';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { hashArgs } from './callLog';
import { approvalIdempotencyKey } from './constants';
import { displayArgs } from './docLabels';
import { ArgsError } from './execute';
import { isEntityId } from './idShape';
import { CONTENT_READERS, FAMILIES, MASTER_DATA_TOOLS, oneLine, type FamilySummary } from './requestFamilies';

export type AmountState = 'rupiah' | 'tanpa_nilai' | 'tidak_diketahui';

/** Code of a refusal: the draft or payment request behind the approval request is not the one that was summarised. */
export const REQUEST_CONTENT_CHANGED = 'REQUEST_CONTENT_CHANGED';
export const REQUEST_CONTENT_CHANGED_MESSAGE = 'Isinya berubah sejak permintaan ini diajukan, jadi tidak dijalankan. Tolak permintaan ini, lalu minta agen mengajukannya lagi.';

const WARNINGS = {
  nilai_tidak_diketahui: 'Nilai permintaan ini tidak diketahui. Baca isinya di layar Persetujuan sebelum memutus.',
  tidak_lolos: 'Isi permintaan tidak lolos pemeriksaan dan kemungkinan ditolak saat dijalankan.',
  saldo_awal: 'Ini mencatat saldo awal, bukan uang yang bergerak.',
  alokasi_otomatis: 'Tidak menyebut Invoice: dipakai untuk Invoice terbuka yang paling lama.',
  sisa_jadi_uang_muka: 'Kelebihan bayar dicatat sebagai uang muka.',
  nilai_perkiraan: 'Harga tidak ditulis di permintaan: nilainya dari PO atau rata-rata stok saat diajukan dan bisa berubah.',
  barang_titipan: 'Barang titipan: stok bertambah tanpa nilai.',
  melebihi_po: 'Menerima barang melebihi jumlah di PO.',
  stok_minus: 'Boleh membuat stok minus.',
  satuan_beda: 'Satuan yang ditulis agen berbeda dari satuan barangnya. Jumlah dihitung dalam satuan barang.',
  tidak_seimbang: 'Debit dan kredit tidak sama.',
  boleh_sebagian: 'Baris yang bermasalah dilewati, jadi yang tercatat bisa kurang dari total ini.',
} as const;
export type WarningCode = keyof typeof WARNINGS;

export interface SummaryLine {
  /** From Entaris (item, service, account); absent when the agent only wrote a name, which is in `teks`. */
  nama?: string;
  pihak?: string;
  tanggal?: string;
  qty?: string;
  satuan?: string;
  gudang?: string;
  harga?: string;
  jumlah?: string;
  /** Stock or money coming in or going out; for a journal line its side. */
  arah?: 'masuk' | 'keluar' | 'debit' | 'kredit';
  /** Written by whoever filled in the line. */
  teks?: string;
}

export interface RequestSummary {
  judul: string;
  pihak?: string;
  tanggal?: string;
  baris: SummaryLine[];
  /** Lines left out of `baris`. */
  barisLain?: number;
  /** Decimal string; only when the state is `rupiah`. */
  total?: string;
  rincian?: { kode: 'subtotal' | 'ppn' | 'pph' | 'potongan' | 'biaya_lain' | 'kas_masuk' | 'kas_keluar'; jumlah: string }[];
  efekStok?: 'masuk' | 'keluar';
  akun?: { akun: string; arah: 'masuk' | 'keluar' }[];
  /** Documents of Entaris it refers to. */
  rujukan?: { jenis: string; nomor: string; jumlah?: string }[];
  /** Account number the money goes to, when it is only digits. */
  rekeningTujuan?: string;
  /** Payee, bank and purpose as typed on the payment request; like teksAgen not for a title or Telegram. */
  penerima?: string;
  lampiran?: number;
  /** Arguments that hold no free text, for a tool without lines. */
  kolom?: { nama: string; nilai: string }[];
  peringatan: { code: WarningCode; message: string }[];
  /** Written by the agent (or the person it copied from): shown apart, never in a title or on Telegram. */
  teksAgen: { kolom: string; isi: string }[];
}

export interface RequestDigest {
  amountState: AmountState;
  amount: Prisma.Decimal | null;
  contentHash: string | null;
  summary: RequestSummary;
}

type SummaryTool = Pick<ToolDef, 'name' | 'handler' | 'params'> & Partial<Pick<ToolDef, 'confirm_template'>>;
export interface Requester { id: string; role: string }

const MAX_LINES = 30;
const MAX_FIELDS = 20;
const MESSAGE_LINES = 5;
/** A Telegram message holds 4096 characters. */
const MESSAGE_LINE_CHARS = 300;
/** Stands in a title for something the agent wrote. */
export const AGENT_TEXT = '[teks agen]';

/** A value of an argument that cannot carry free text; undefined when it can, or when it has none to show. */
function plainValue(param: ToolParam | undefined, value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'ya' : 'tidak';
  if (typeof value !== 'string') return undefined;
  if (isEntityId(value)) return `#${value.slice(0, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) || /^-?\d{1,15}(\.\d{1,4})?$/.test(value)) return value;
  return param?.enum?.includes(value) ? value : undefined;
}

interface ShownArgs {
  /** Per argument: a name or number from Entaris, or a plain value. Arrays stay, for their length. */
  safe: Record<string, unknown>;
  written: RequestSummary['teksAgen'];
}

async function showArgs(tool: SummaryTool, args: Record<string, unknown>): Promise<ShownArgs> {
  const labels = await displayArgs(tool.handler, args);
  const params = new Map((tool.params ?? []).map((p) => [p.name, p]));
  const safe: Record<string, unknown> = {};
  const written: RequestSummary['teksAgen'] = [];
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined || value === null || value === '') continue;
    // The name of an argument the tool does not have is text of the agent as well.
    const known = params.has(name);
    const shown = Array.isArray(value) ? value : labels[name] !== value ? labels[name] : plainValue(params.get(name), value);
    if (shown !== undefined || typeof value === 'string') safe[name] = shown ?? AGENT_TEXT;
    if (typeof value !== 'string' || shown !== undefined || written.length >= MAX_FIELDS) continue;
    written.push(known ? { kolom: name, isi: oneLine(value) } : { kolom: 'argumen lain', isi: oneLine(`${name}: ${value}`) });
  }
  return { safe, written };
}

/** The confirm template of the tool, filled in without a word of the agent and without a bare id. */
function titleOf(tool: SummaryTool, safe: Record<string, unknown>): string {
  return (tool.confirm_template ?? '').replace(/\{(\w+)\}/g, (_m, name: string) => {
    const value = Object.hasOwn(safe, name) ? safe[name] : undefined;
    return Array.isArray(value) ? String(value.length) : value === undefined ? '-' : String(value);
  });
}

const warn = (codes: readonly WarningCode[]): RequestSummary['peringatan'] => [...new Set(codes)].map((code) => ({ code, message: WARNINGS[code] }));

const UNKNOWN: FamilySummary = { state: 'tidak_diketahui' };

/** The family's summary; a request that its own route would refuse, or that cannot be read, has no known value. */
async function summarize(tool: SummaryTool, args: Record<string, unknown>, content: unknown, requester: Requester): Promise<FamilySummary> {
  const family = Object.hasOwn(FAMILIES, tool.name) ? FAMILIES[tool.name] : undefined;
  if (!family) return MASTER_DATA_TOOLS.has(tool.name) ? { state: 'tanpa_nilai' } : UNKNOWN;
  try {
    return await family({ tool, args, content, requester });
  } catch (err) {
    if (err instanceof BusinessError || err instanceof ArgsError) return { ...UNKNOWN, warnings: ['tidak_lolos'] };
    logger.error({ err, tool: tool.name }, 'MCP: ringkasan permintaan gagal disusun');
    return UNKNOWN;
  }
}

const readContent = (tool: string, args: Record<string, unknown>): Promise<unknown> | undefined =>
  (Object.hasOwn(CONTENT_READERS, tool) ? CONTENT_READERS[tool](String(args.id ?? '')) : undefined);

/** Everything the server can say about a call that is about to wait for a decision. */
export async function describeRequest(tool: SummaryTool, args: Record<string, unknown>, requester: Requester): Promise<RequestDigest> {
  // Read once, so the summary and the fingerprint are of the same content.
  const content = await readContent(tool.name, args);
  const [{ safe, written }, family] = await Promise.all([showArgs(tool, args), summarize(tool, args, content, requester)]);
  const { state, total, warnings = [], lines = [], ...rest } = family;
  const amount = state === 'rupiah' && total ? new Prisma.Decimal(total.toFixed(2)) : null;
  const known = new Set((tool.params ?? []).map((p) => p.name));
  const fields = Object.entries(safe).filter(([name, value]) => name !== 'id' && known.has(name) && typeof value === 'string' && value !== AGENT_TEXT);
  const unknown = state === 'tidak_diketahui' || (state === 'rupiah' && !amount);
  return {
    amountState: unknown ? 'tidak_diketahui' : state,
    amount,
    contentHash: content === undefined ? null : hashArgs(content),
    summary: {
      judul: titleOf(tool, safe),
      ...rest,
      baris: lines.slice(0, MAX_LINES),
      ...(lines.length > MAX_LINES ? { barisLain: lines.length - MAX_LINES } : {}),
      ...(amount ? { total: amount.toFixed(2) } : {}),
      ...(Object.hasOwn(FAMILIES, tool.name) ? {} : { kolom: fields.slice(0, MAX_FIELDS).map(([nama, nilai]) => ({ nama, nilai: String(nilai) })) }),
      peringatan: warn([...(unknown ? ['nilai_tidak_diketahui' as const] : []), ...warnings]),
      teksAgen: written,
    },
  };
}

/**
 * Whether what the request points at differs from what the approver was shown. Requests from before the
 * fingerprint existed have none. Neither does it matter once a run of this request holds its
 * Idempotency-Key: the route then answers from that run and posts nothing.
 */
export async function contentChanged(request: Pick<ApprovalRequest, 'id' | 'requestedBy' | 'contentHash'>, tool: string, args: Record<string, unknown>): Promise<boolean> {
  if (!request.contentHash) return false;
  const run = await prisma.idempotencyKey.findUnique({
    where: { userId_key: { userId: request.requestedBy, key: approvalIdempotencyKey(request.id) } }, select: { id: true },
  });
  return !run && hashArgs(await readContent(tool, args)) !== request.contentHash;
}

const rupiah = (amount: string): string => `Rp ${Number(amount).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;

function lineText(line: SummaryLine, index: number): string {
  const parts = [
    line.tanggal, line.arah, line.nama ?? `baris ${index + 1} ${AGENT_TEXT}`, line.pihak,
    line.qty && `${line.qty}${line.satuan ? ` ${line.satuan}` : ''}`,
    line.gudang && `gudang ${line.gudang}`, line.jumlah && rupiah(line.jumlah),
  ];
  return `- ${parts.filter(Boolean).join(', ')}`.slice(0, MESSAGE_LINE_CHARS);
}

/** The summary for a notification: it also goes to Telegram, so nothing the agent wrote is in it. */
export function messageLines({ amountState, summary }: RequestDigest): string {
  const { pihak, tanggal, total, rekeningTujuan, baris, barisLain = 0, kolom = [], teksAgen, peringatan } = summary;
  const more = Math.max(0, baris.length - MESSAGE_LINES) + barisLain;
  const facts = amountState === 'tidak_diketahui' ? [] : [
    pihak && `Pihak: ${pihak}`,
    tanggal && `Tanggal: ${tanggal}`,
    total && `Nilai: ${rupiah(total)}`,
    rekeningTujuan && `Rekening tujuan: ${rekeningTujuan}`,
    ...baris.slice(0, MESSAGE_LINES).map(lineText),
    more > 0 && `… dan ${more} baris lain`,
    ...kolom.map(({ nama, nilai }) => `${nama}: ${nilai}`),
    teksAgen.length > 0 && `Ditulis agen, baca di layar Persetujuan: ${teksAgen.map((t) => t.kolom).join(', ')}`,
  ];
  return [...facts, ...peringatan.map((p) => `⚠️ ${p.message}`)].filter(Boolean).join('\n');
}
