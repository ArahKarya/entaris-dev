// Pratinjau satu panggilan tool domain TANPA menjalankannya: dipakai klien agen untuk menampilkan
// kartu konfirmasi ("Ajukan PO ...? Ya/Batal") sebelum panggilan sungguhan. Teks kartu berasal dari
// confirm_template registry, bukan dari model. Kartu ditegakkan oleh klien (klien yang memanggil
// pratinjau lalu tool dengan argumen yang sama); pemeriksaan di sini sama dengan panggilan sungguhan
// sebatas tier, RBAC dan argumen, bukan aturan bisnis handler (periode tutup, data tidak ada).

import type { ToolDef, ToolParam } from '../ai/types';
import type { Language } from '../utils/language';
import { clearedParams } from './args';
import { titleFrom, type TitleData } from './requestTitle';
import { CLEARED } from './constants';
import { displayArgs } from './docLabels';
import type { ToolDecision } from './policy';

const MAX_FACTS = 8;
const MAX_VALUE_CHARS = 80;

/**
 * Tool tulis yang HANYA membuat/mengubah dokumen draft (tanpa GL/stok/WAC, belum diajukan): tidak
 * perlu kartu. Daftar eksplisit, bukan turunan `draftCapable` (flag itu juga dipasang pada hapus,
 * submit dan posting). Tool baru otomatis butuh kartu sampai ditambahkan di sini.
 */
export const DRAFT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'kas_buat_draft_dari_baris', 'kas_draft_tambah_baris', 'kas_draft_ubah_baris', 'kas_draft_ubah_header',
  'prod_draft_create', 'prod_draft_update', 'opn_draft_create', 'opn_draft_update', 'opn_draft_recheck',
  'po_create', 'po_update', 'so_create', 'so_update', 'quot_create', 'quot_update', 'inq_create', 'inq_update',
  'gmr_create', 'gmr_create_from_wo', 'gmr_update',
  'payreq_create', 'payreq_update', 'payreq_settlement_save', 'payreq_attachment_add',
]);

/** Argument of a draft-only tool that deletes lines: such a call gets a card, like the tools that delete. */
const DELETES_LINES: Readonly<Record<string, string>> = { opn_draft_update: 'hapusItemIds' };

function deletesLines(tool: string, args: Record<string, unknown>): boolean {
  const ids = args[DELETES_LINES[tool] ?? ''];
  return Array.isArray(ids) && ids.length > 0;
}

export type PreviewAction = 'baca' | 'draft' | 'persetujuan' | 'langsung' | 'konfirmasi_sendiri';

export interface ToolPreview {
  ok: true;
  tool: string;
  judul: string;
  risk: ToolDef['risk'];
  /** apa yang terjadi bila dipanggil: baca, membuat draft, masuk antrian persetujuan, langsung dieksekusi, atau
   *  menunggu pengguna itu sendiri menekan Jalankan di Entaris (hanya selama pilihan konfirmasi_sendiri menyala) */
  tindakan: PreviewAction;
  /** true = agen wajib meminta konfirmasi pengguna sebelum memanggil */
  perlu_konfirmasi: boolean;
  konfirmasi: string;
  efek?: string;
  rincian: Array<{ label: string; value: string }>;
}

function action(tool: Pick<ToolDef, 'name' | 'risk'>, decision: Exclude<ToolDecision, 'deny'>): PreviewAction {
  if (tool.risk === 'read') return 'baca';
  if (decision === 'queue') return 'persetujuan';
  return tool.risk === 'write' && DRAFT_ONLY_TOOLS.has(tool.name) ? 'draft' : 'langsung';
}

function display(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (Array.isArray(value)) return `${value.length} baris`;
  if (typeof value === 'object') return undefined;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS - 1)}…` : text;
}

/** Argumen skalar (dan jumlah baris array) dalam urutan parameter terdokumentasi; argumen yang
 *  tidak dikenal tool (diabaikan saat dipanggil) tidak ditampilkan. */
function facts(params: ToolParam[] | undefined, args: Record<string, unknown>): ToolPreview['rincian'] {
  const known = (params ?? []).map((p) => p.name);
  const cleared = clearedParams({ params }, args);
  const order = known.length ? known.filter((n) => n in args || cleared.includes(n)) : Object.keys(args);
  const out: ToolPreview['rincian'] = [];
  for (const name of order) {
    const value = cleared.includes(name) ? CLEARED : display(args[name]);
    if (value !== undefined) out.push({ label: name, value });
    if (out.length >= MAX_FACTS) break;
  }
  return out;
}

/** The confirmation is for the person who asked, so it may repeat what they wrote. */
function titleData(tool: ToolDef, args: Record<string, unknown>): TitleData {
  const values = Object.entries(args).flatMap(([name, value]): [string, string][] => {
    if (Array.isArray(value)) return [[name, String(value.length)]];
    return value === null || value === undefined || typeof value === 'object' ? [] : [[name, String(value)]];
  });
  return { values: Object.fromEntries(values), cleared: clearedParams(tool, args) };
}

/**
 * `confirmSelf`: the call would wait for the person's own press. `brief`: for a group chat under `grup_ringkas`;
 * ids stay as they were sent, because a label can be the name of a Customer or Supplier.
 */
export async function buildPreview(
  tool: ToolDef, decision: Exclude<ToolDecision, 'deny'>, rawArgs: Record<string, unknown>, { confirmSelf, brief, lang = 'id' }: { confirmSelf?: boolean; brief?: boolean; lang?: Language } = {},
): Promise<ToolPreview> {
  const tindakan = confirmSelf ? 'konfirmasi_sendiri' : action(tool, decision);
  // Kartu menyebut nomor dokumen / nama, bukan UUID; argumen asli tidak diubah.
  const args = brief ? rawArgs : await displayArgs(tool.handler, rawArgs);
  return {
    ok: true,
    tool: tool.name,
    judul: tool.desc,
    risk: tool.risk,
    tindakan,
    // Draft murni tidak berefek GL/stok dan ditinjau manusia saat diajukan: tanpa kartu. Konfirmasi sendiri
    // juga: tombol Jalankan sudah konfirmasinya, kartu Ya/Batal di depannya menjadi tekan kedua.
    perlu_konfirmasi: tindakan === 'persetujuan' || tindakan === 'langsung' || deletesLines(tool.name, rawArgs),
    konfirmasi: titleFrom(tool, titleData(tool, args), lang) || `Jalankan ${tool.name}`,
    ...(tool.postingEffect ? { efek: tool.postingEffect } : {}),
    rincian: facts(tool.params, args),
  };
}
