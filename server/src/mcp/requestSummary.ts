// What an approver reads about an AIRA request that waits for a decision (plan step 13 §2.3): title, value
// and lines from Entaris itself, and apart from them what the agent wrote. A call that runs at once never
// gets here. The families that can be summarised are in requestFamilyTable.ts; anything else is
// `tidak_diketahui`, which the approver is told and which takes the buttons out of Telegram.

import { Prisma, type ApprovalRequest } from '@prisma/client';
import type { ToolDef, ToolParam } from '../ai/types';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { CLEAR_ARG, clearableParams, clearedParams, isEmptyArg } from './args';
import { hashArgs } from './callLog';
import { approvalIdempotencyKey, CLEARED } from './constants';
import { labelArgs } from './docLabels';
import { ArgsError } from './execute';
import { isEntityId } from './idShape';
import { MASTER_DATA_TOOLS, oneLine, postingDay, type FamilySummary } from './requestFamilies';
import { CONTENT_READERS, FAMILIES } from './requestFamilyTable';
import { titleFrom, type TitleData } from './requestTitle';

export type AmountState = 'rupiah' | 'tanpa_nilai' | 'tidak_diketahui';

/** Code of a refusal: the draft, document or price behind the approval request is not the one that was summarised. */
export const REQUEST_CONTENT_CHANGED = 'REQUEST_CONTENT_CHANGED';
export const REQUEST_CONTENT_CHANGED_MESSAGE = 'Isi atau harganya berubah sejak permintaan ini diajukan, jadi tidak dijalankan. Tolak permintaan ini, lalu minta agen mengajukannya lagi.';
/** The same for whoever pressed Jalankan on their own request: they may not be able to reject it, and it expires by itself. */
export const OWN_REQUEST_CONTENT_CHANGED_MESSAGE = 'Isi atau harganya berubah sejak permintaan ini diajukan, jadi tidak dijalankan. Minta AIRA mengajukannya lagi.';

/** The Approvals screen has its own text per code (client approvals.json `aiTool.warning`). */
export const WARNINGS = {
  nilai_tidak_diketahui: 'Nilai permintaan ini tidak diketahui. Baca isinya di layar Persetujuan sebelum memutus.',
  tidak_lolos: 'Isi permintaan tidak lolos pemeriksaan dan kemungkinan ditolak saat dijalankan.',
  saldo_awal: 'Ini mencatat saldo awal, bukan uang yang bergerak.',
  alokasi_otomatis: 'Tidak menyebut Invoice: dipakai untuk Invoice terbuka yang paling lama.',
  sisa_jadi_uang_muka: 'Kelebihan bayar dicatat sebagai uang muka.',
  nilai_perkiraan: 'Harga tidak ditulis di permintaan: nilainya dari PO, standar biaya, atau rata-rata stok saat diajukan. Bila harganya berubah sebelum disetujui, permintaan ini tidak dijalankan.',
  barang_titipan: 'Barang titipan: stok bertambah tanpa nilai.',
  melebihi_po: 'Menerima barang melebihi jumlah di PO.',
  stok_minus: 'Boleh membuat stok minus.',
  satuan_beda: 'Satuan yang ditulis berbeda dari satuan barangnya. Jumlah dihitung dalam satuan barang.',
  tanggal_tidak_baku: 'Tanggalnya tidak ditulis sebagai YYYY-MM-DD, jadi bisa terbaca lain dari tanggal dokumennya. Baca tanggal dokumennya di layar Persetujuan.',
  akun_pendapatan_lain: 'Ada baris dengan akun pendapatan yang dipilih agen, bukan akun bawaannya. Periksa akun di tiap baris.',
  rekening_tidak_tampil: 'Nomor rekening di pengajuan bukan angka saja, jadi tidak ditampilkan di sini. Baca di layar Persetujuan.',
  penerima_beda: 'Nama penerima atau pemilik rekening di pengajuan berbeda dari nama Supplier atau karyawannya.',
  tidak_seimbang: 'Debit dan kredit tidak sama.',
  kemungkinan_tagihan_ganda: 'Kemungkinan tagihan ganda. Periksa Invoice Pembelian Supplier ini sebelum membayar.',
  tanpa_jurnal: 'Hanya dicatat di daftarnya: tidak ada jurnal yang dibuat.',
  posting_berkala: 'Nilai ini dicatat lagi pada setiap jatuh tempo, tanpa persetujuan baru.',
  templat_nonaktif: 'Template ini sudah dinonaktifkan. Bila disetujui, jurnalnya tetap dicatat.',
  baris_orang_lain: 'Sebagian baris draft diisi atau diubah orang lain, bukan pengaju. Namanya ada di tiap baris draft Stok Opname.',
  hitungan_dipastikan: 'Stok sebagian baris bergerak sesudah dihitung. Hitungannya hanya dipastikan masih benar, tidak dihitung ulang.',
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
  /** Revenue account a line of a sales invoice posts to. */
  akun?: string;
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
  /** The account number as typed, when it is not only digits; like teksAgen not for a title or Telegram. */
  rekeningKetikan?: string;
  /** Payee, bank and purpose as typed on the payment request; the same goes for it. */
  penerima?: string;
  lampiran?: number;
  /** Arguments that hold no free text and that nothing above states. */
  kolom?: { nama: string; nilai: string }[];
  peringatan: { code: WarningCode; message: string }[];
  /**
   * Written by the agent (or the person it copied from): shown apart, never in a title or on Telegram.
   * Also the free text of a record an argument points at, and lists and objects nothing above states.
   */
  teksAgen: { kolom: string; isi: string }[];
}

export interface RequestDigest {
  amountState: AmountState;
  amount: Prisma.Decimal | null;
  contentHash: string | null;
  /** What contentHash is of, only when rounding may still move it. */
  fixedContent?: unknown;
  /** What contentHash was read from; not stored. */
  content?: unknown;
  summary: RequestSummary;
  /** What `summary.judul` is composed of, for a reader of another language (requestTitle.ts). */
  title: TitleData;
}

type SummaryTool = Pick<ToolDef, 'name' | 'handler' | 'params'> & Partial<Pick<ToolDef, 'confirm_template' | 'confirm_template_en'>>;
export interface Requester { id: string; role: string }

const MAX_LINES = 30;
/** Fields in a message, and arguments the tool does not have in a summary; its own are all in there. */
const MAX_FIELDS = 20;
const MESSAGE_LINES = 5;
/** A Telegram message holds 4096 characters. */
const MESSAGE_LINE_CHARS = 300;
/** Stands in a message for something the agent wrote. A title leaves it out. */
export const AGENT_TEXT = '[teks agen]';

/** A value of an argument that cannot carry free text; undefined when it can, or when it has none to show. */
function plainValue(param: ToolParam | undefined, value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'ya' : 'tidak';
  if (typeof value !== 'string') return undefined;
  if (isEntityId(value)) return `#${value.slice(0, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return postingDay(value) === value ? value : undefined;
  if (/^-?\d{1,15}(\.\d{1,4})?$/.test(value)) return value;
  return param?.enum?.includes(value) ? value : undefined;
}

interface ShownArgs {
  /** Per argument: a name or number from Entaris, or a plain value. Arrays stay, for their length. */
  safe: Record<string, unknown>;
  written: RequestSummary['teksAgen'];
  /** Lists and objects, for when the family does not state them. */
  nested: RequestSummary['teksAgen'];
  /** Arguments the tool does not have; even their name is text of the agent. */
  unknown: RequestSummary['teksAgen'];
}

const FULL_ID = /\b(?:([0-9a-f]{8})-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|(c[a-z0-9]{7})[a-z0-9]{13,25})\b/gi;
const asJson = (value: unknown): string => oneLine(JSON.stringify(value).replace(FULL_ID, (_m, uuid?: string, cuid?: string) => `#${uuid ?? cuid}`));

function unknownArgs(entries: [string, unknown][]): RequestSummary['teksAgen'] {
  const shown = entries.slice(0, MAX_FIELDS).map(([name, value]) => ({ kolom: 'argumen lain', isi: oneLine(`${name}: ${typeof value === 'string' ? value : asJson(value)}`) }));
  return entries.length > MAX_FIELDS ? [...shown, { kolom: 'argumen lain', isi: `${entries.length - MAX_FIELDS} lagi` }] : shown;
}

async function showArgs(tool: SummaryTool, args: Record<string, unknown>): Promise<ShownArgs> {
  const labels = await labelArgs(tool.handler, args);
  const params = new Map((tool.params ?? []).map((p) => [p.name, p]));
  const safe: Record<string, unknown> = {};
  const written: RequestSummary['teksAgen'] = [];
  const nested: RequestSummary['teksAgen'] = [];
  // What buildRequest leaves out is not sent either.
  const sent = Object.entries(args).filter(([name, v]) => !isEmptyArg(v) && !(name === CLEAR_ARG && clearableParams(tool).length));
  for (const name of clearedParams(tool, args)) safe[name] = CLEARED;
  for (const [name, value] of sent) {
    const label = Object.hasOwn(labels, name) ? labels[name] : undefined;
    const shown = Array.isArray(value) ? value : label?.plain ?? plainValue(params.get(name), value);
    if (shown !== undefined || typeof value === 'string') safe[name] = shown ?? AGENT_TEXT;
    if (!params.has(name)) continue;
    if (typeof value === 'object') nested.push({ kolom: name, isi: asJson(value) });
    else if (label?.written) written.push({ kolom: name, isi: label.written });
    else if (shown === undefined && typeof value === 'string') written.push({ kolom: name, isi: oneLine(value) });
  }
  return { safe, written, nested, unknown: unknownArgs(sent.filter(([n]) => !params.has(n))) };
}

/** What the title of the tool is filled in with: no word of the agent and no bare id. */
function titleData(tool: SummaryTool, args: Record<string, unknown>, safe: Record<string, unknown>): TitleData {
  const names = new Set([...(tool.confirm_template ?? '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
  const cleared = clearedParams(tool, args);
  const values = Object.entries(safe).filter(([name, value]) => names.has(name) && value !== AGENT_TEXT && value !== CLEARED);
  return { values: Object.fromEntries(values.map(([name, value]) => [name, String(Array.isArray(value) ? value.length : value)])), ...(cleared.length ? { cleared } : {}) };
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

async function readContent(tool: SummaryTool, args: Record<string, unknown>, requesterId: string): Promise<{ content?: unknown; kept?: unknown; hash: string | null }> {
  if (!Object.hasOwn(CONTENT_READERS, tool.name)) return { hash: null };
  const { read, fixed } = CONTENT_READERS[tool.name];
  const content = await read({ tool, args, requesterId });
  const kept = fixed(content);
  return { content, kept, hash: kept === null ? null : hashArgs(kept) };
}

/** Content that cannot be read for another reason than the request itself must not keep it from waiting: its value is unknown then. */
function unreadable(tool: SummaryTool, err: unknown): Awaited<ReturnType<typeof readContent>> {
  logger.error({ err, tool: tool.name }, 'MCP: isi permintaan tidak terbaca');
  return { hash: null };
}

/** Everything the server can say about a call that is about to wait for a decision. */
export async function describeRequest(tool: SummaryTool, args: Record<string, unknown>, requester: Requester): Promise<RequestDigest> {
  // Read once, so the summary and the fingerprint are of the same content.
  const { content, kept, hash } = await readContent(tool, args, requester.id).catch((err) => unreadable(tool, err));
  const [{ safe, written, nested, unknown: others }, family] = await Promise.all([showArgs(tool, args), summarize(tool, args, content, requester)]);
  const { state, total, warnings = [], lines = [], states = [], ...rest } = family;
  const amount = state === 'rupiah' && total ? new Prisma.Decimal(total.toFixed(2)) : null;
  const inTitle = (tool.confirm_template ?? '').includes('{id}') ? ['id'] : [];
  const stated = new Set([...inTitle, ...states]);
  const known = new Set((tool.params ?? []).map((p) => p.name));
  const fields = Object.entries(safe).filter(([name, value]) => known.has(name) && !stated.has(name) && typeof value === 'string' && value !== AGENT_TEXT);
  const unknown = state === 'tidak_diketahui' || (state === 'rupiah' && !amount);
  const title = titleData(tool, args, safe);
  return {
    amountState: unknown ? 'tidak_diketahui' : state,
    amount,
    contentHash: hash,
    content,
    title,
    ...(hash && CONTENT_READERS[tool.name].sameButRounding ? { fixedContent: kept } : {}),
    summary: {
      judul: titleFrom(tool, title, 'id'),
      ...rest,
      baris: lines.slice(0, MAX_LINES),
      ...(lines.length > MAX_LINES ? { barisLain: lines.length - MAX_LINES } : {}),
      ...(amount ? { total: amount.toFixed(2) } : {}),
      ...(fields.length > 0 ? { kolom: fields.map(([nama, nilai]) => ({ nama, nilai: String(nilai) })) } : {}),
      peringatan: warn([...(unknown ? ['nilai_tidak_diketahui' as const] : []), ...warnings]),
      teksAgen: [...written, ...nested.filter((n) => !stated.has(n.kolom)), ...others],
    },
  };
}

/**
 * Whether what the request points at differs from what the approver was shown. Requests from before the
 * fingerprint existed have none. Neither does it matter once a run of this request holds its
 * Idempotency-Key: the route then answers from that run and posts nothing.
 */
export async function contentChanged(request: Pick<ApprovalRequest, 'id' | 'requestedBy' | 'contentHash' | 'payload'>, tool: SummaryTool, args: Record<string, unknown>): Promise<boolean> {
  if (!request.contentHash) return false;
  const run = await prisma.idempotencyKey.findUnique({
    where: { userId_key: { userId: request.requestedBy, key: approvalIdempotencyKey(request.id) } }, select: { id: true },
  });
  if (run) return false;
  const now = await readContent(tool, args, request.requestedBy);
  if (now.hash === request.contentHash) return false;
  const { fixedContent } = request.payload as { fixedContent?: unknown };
  return !CONTENT_READERS[tool.name]?.sameButRounding?.(fixedContent, now.content);
}

/**
 * Whether a waiting request with the same arguments also has the content that was read for this call. One
 * whose draft, document or price changed since is refused at the approval, so it cannot answer for a new call.
 */
export function sameContent(request: Pick<ApprovalRequest, 'contentHash' | 'payload'>, tool: string, { contentHash, content }: RequestDigest): boolean {
  if (!request.contentHash || !contentHash || request.contentHash === contentHash) return true;
  const { fixedContent } = request.payload as { fixedContent?: unknown };
  return !!CONTENT_READERS[tool]?.sameButRounding?.(fixedContent, content);
}

const rupiah = (amount: string): string => `Rp ${Number(amount).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;

function lineText(line: SummaryLine, index: number): string {
  const parts = [
    line.tanggal, line.arah, line.nama ?? `baris ${index + 1} ${AGENT_TEXT}`, line.pihak,
    line.qty && `${line.qty}${line.satuan ? ` ${line.satuan}` : ''}`,
    line.gudang && `gudang ${line.gudang}`, line.jumlah && rupiah(line.jumlah), line.akun && `akun ${line.akun}`,
  ];
  return `- ${parts.filter(Boolean).join(', ')}`.slice(0, MESSAGE_LINE_CHARS);
}

const PARTS: Record<NonNullable<RequestSummary['rincian']>[number]['kode'], string> = {
  subtotal: 'Subtotal', ppn: 'PPN', pph: 'PPh', potongan: 'Potongan', biaya_lain: 'Biaya lain', kas_masuk: 'Kas masuk', kas_keluar: 'Kas keluar',
};

/**
 * The summary for a notification: it also goes to Telegram, so nothing the agent wrote is in it.
 * `withParts` adds what the total is made of, for whoever runs the request from the message alone.
 */
export function messageLines({ amountState, summary }: RequestDigest, { withParts = false } = {}): string {
  const { pihak, tanggal, total, rincian = [], rekeningTujuan, penerima, rujukan = [], baris, barisLain = 0, kolom = [], teksAgen, peringatan } = summary;
  const more = Math.max(0, baris.length - MESSAGE_LINES) + barisLain;
  const facts = amountState === 'tidak_diketahui' ? [] : [
    pihak && `Pihak: ${pihak}`,
    tanggal && `Tanggal: ${tanggal}`,
    total && `Nilai: ${rupiah(total)}`,
    ...(withParts ? rincian.map((r) => `${PARTS[r.kode]}: ${rupiah(r.jumlah)}`) : []),
    rekeningTujuan && `Rekening tujuan: ${rekeningTujuan}`,
    penerima && 'Nama penerima dan rekening ditulis di pengajuan, baca di layar Persetujuan',
    ...rujukan.slice(0, MESSAGE_LINES).map((r) => `${r.jenis}: ${r.nomor}${r.jumlah ? `, ${rupiah(r.jumlah)}` : ''}`),
    rujukan.length > MESSAGE_LINES && `… dan ${rujukan.length - MESSAGE_LINES} rujukan lain`,
    ...baris.slice(0, MESSAGE_LINES).map(lineText),
    more > 0 && `… dan ${more} baris lain`,
    ...kolom.slice(0, MAX_FIELDS).map(({ nama, nilai }) => `${nama}: ${nilai}`),
    kolom.length > MAX_FIELDS && `… dan ${kolom.length - MAX_FIELDS} isian lain`,
    teksAgen.length > 0 && `Ditulis agen, baca di layar Persetujuan: ${[...new Set(teksAgen.map((t) => t.kolom))].join(', ')}`,
  ];
  return [...facts, ...peringatan.map((p) => `⚠️ ${p.message}`)].filter(Boolean).join('\n');
}
