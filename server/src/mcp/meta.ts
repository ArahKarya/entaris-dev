// Meta tool MCP: cari_tool, dokumen_tool, whoami (+ baca_tool dan panggil_tool untuk mode ringkas).
// Hanya membaca registry/katalog — tidak menyentuh data bisnis.

import { TOOLSETS } from '../ai/types';
import { summarizeToolsets, tierMeaning } from '../ai/identityBlock';
import { GROUP_MEANING } from './groupAnswer';
import { CLOUD_CHANNEL } from './constants';
import { effectiveUserTier } from './policy';
import { getTool } from '../ai/registry';
import { docForProcedure, docForTool, docForToolset, openProcedures, openToolsets } from './catalogDocs';
import { MAX_QUERY, rankTools } from './toolSearch';
import type { AllowedTool } from './toolAccess';
import type { ActorContext } from './context';
import { inputSchemaFor, RESULT_ENVELOPE, type McpToolDef } from './schema';

export const META_TOOL_NAMES = ['cari_tool', 'dokumen_tool', 'whoami', 'pratinjau_tool', 'baca_tool', 'panggil_tool'] as const;
export type MetaToolName = (typeof META_TOOL_NAMES)[number];
export const isMetaTool = (n: string): n is MetaToolName => (META_TOOL_NAMES as readonly string[]).includes(n);

const ro = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

/** `hidden` as for dokumenTool, so the procedures offered here are the ones it answers; without a person, all of them. */
export function metaToolDefs(compact: boolean, hidden: ReadonlySet<string> = new Set()): McpToolDef[] {
  const procedures = openProcedures(hidden);
  const defs: McpToolDef[] = [
    {
      name: 'cari_tool',
      description: 'Cari tool Entaris yang boleh Anda pakai berdasarkan permintaan sehari-hari (Indonesia atau Inggris) / toolset / risk; yang paling cocok di atas. Mulai dari sini bila belum tahu nama tool-nya. Hasil menyertakan tier (langsung / persetujuan) dan argumen wajib.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: `Tindakan dan dokumennya, mis. "buat invoice penjualan", atau nama tool. Hanya ${MAX_QUERY} karakter pertama yang dibaca.` },
          toolset: { type: 'string', enum: [...TOOLSETS], description: 'Batasi ke satu toolset.' },
          risk: { type: 'string', enum: ['read', 'write', 'critical'], description: 'Batasi ke tingkat risiko.' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maksimal hasil (bawaan 20).' },
        },
      },
      annotations: ro('Cari tool'),
    },
    {
      name: 'dokumen_tool',
      description: 'Ambil dokumentasi (markdown) satu tool (parameter, contoh, efek pembukuan) beserta inputSchema-nya (JSON Schema argumen), satu toolset (alur bisnis), atau satu prosedur: langkah sebuah pekerjaan dari awal sampai akhir (tool berurutan, asal tiap ID, siapa menyetujui, cara melanjutkan dan membatalkan). Baca sebelum memakai tool write/critical yang belum dikenal.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Nama tool, mis. so_submit.' },
          toolset: { type: 'string', enum: [...TOOLSETS], description: 'ID toolset (alur bisnis + daftar tool).' },
          ...(procedures.length ? { prosedur: { type: 'string', enum: procedures.map((p) => p.id), description: `Pekerjaan: ${procedures.map((p) => `${p.id} = ${p.title}`).join('; ')}.` } } : {}),
        },
      },
      annotations: ro('Dokumentasi tool'),
    },
    {
      name: 'whoami',
      description: 'Siapa Anda bertindak sebagai: pengguna Entaris, jabatan AIRA, level akses (read/standard/direct), channel, dan toolset yang boleh dipakai. Hasil menyertakan identity_prompt (blok identitas siap pakai). Panggil di awal percakapan untuk menyesuaikan persona dan batasan.',
      inputSchema: { type: 'object', properties: {} },
      annotations: ro('Identitas aktor'),
    },
    {
      name: 'pratinjau_tool',
      description: 'Pratinjau satu panggilan tool TANPA menjalankannya: argumen divalidasi, lalu hasilnya menyebut tindakan (baca / draft / persetujuan / langsung), apakah pengguna perlu konfirmasi, teks konfirmasi resmi, efek pembukuan, dan rincian argumen. Tidak ada data yang berubah.',
      inputSchema: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'Nama tool, mis. po_create.' },
          args: { type: 'object', additionalProperties: true, description: 'Argumen yang akan dipakai.' },
        },
        required: ['tool'],
      },
      annotations: ro('Pratinjau tool'),
    },
  ];
  if (compact) {
    defs.push({
      name: 'baca_tool',
      description: 'Jalankan tool BACA (risk read) berdasarkan nama, dengan {tool, args}. Tidak pernah mengubah data: tool tulis dan kritis ditolak di sini dan dipanggil lewat panggil_tool.',
      inputSchema: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'Nama tool baca dari cari_tool (risk: read).' },
          args: { type: 'object', additionalProperties: true, description: 'Argumen tool.' },
        },
        required: ['tool'],
      },
      annotations: ro('Baca data'),
    }, {
      name: 'panggil_tool',
      description: 'Panggil tool Entaris berdasarkan nama (mode ringkas). Cari dulu dengan cari_tool, baca dokumen_tool, lalu panggil di sini dengan {tool, args}. Aturan tier/persetujuan sama persis dengan memanggil tool langsung.',
      inputSchema: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'Nama tool dari cari_tool.' },
          args: { type: 'object', additionalProperties: true, description: 'Argumen tool.' },
        },
        required: ['tool'],
      },
      annotations: { title: 'Panggil tool', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    });
  }
  return defs.map((def) => ({ ...def, outputSchema: RESULT_ENVELOPE }));
}

export interface MetaResult {
  structured: Record<string, unknown>;
  isError: boolean;
}

const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const NOTHING_FOUND = 'Tidak ada tool yang cocok. Sebut dokumen atau datanya, mis. "invoice penjualan" atau "stok gudang", atau pilih toolset.';

export function cariTool(allowed: AllowedTool[], args: Record<string, unknown>): MetaResult {
  const query = typeof args.query === 'string' ? args.query : '';
  const toolset = typeof args.toolset === 'string' ? args.toolset : undefined;
  const risk = typeof args.risk === 'string' ? args.risk : undefined;
  const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));

  const inScope = allowed.filter((a) => (!toolset || a.tool.toolset === toolset) && (!risk || a.tool.risk === risk));
  const ranked = rankTools(inScope, query);
  const hints = [
    ...(query.length > MAX_QUERY ? [`Hanya ${MAX_QUERY} karakter pertama dari query yang dibaca.`] : []),
    ...(ranked.length > limit ? [`Ada ${ranked.length - limit} hasil lagi; persempit query/toolset/risk.`] : []),
    ...(ranked.length === 0 ? [NOTHING_FOUND] : []),
  ];

  return {
    isError: false,
    structured: {
      total: ranked.length,
      shown: Math.min(limit, ranked.length),
      tools: ranked.slice(0, limit).map(({ item: a }) => ({
        name: a.tool.name,
        toolset: a.tool.toolset,
        risk: a.tool.risk,
        tier: a.decision === 'queue' || a.awaitsDocument ? 'persetujuan' : 'langsung',
        desc: short(a.tool.desc),
        wajib: (a.tool.params ?? []).filter((p) => p.required).map((p) => p.name),
      })),
      ...(hints.length > 0 ? { hint: hints.join(' ') } : {}),
    },
  };
}

/** `hidden`: tools that do not exist for this caller (toolAccess.describedToolsFor); neither they nor their mentions are shown. */
export function dokumenTool(args: Record<string, unknown>, allowedNames: ReadonlySet<string>, hidden: ReadonlySet<string> = new Set()): MetaResult {
  const name = typeof args.name === 'string' ? args.name : undefined;
  const toolset = typeof args.toolset === 'string' ? args.toolset : undefined;
  const prosedur = typeof args.prosedur === 'string' ? args.prosedur : undefined;
  if (!name && !toolset && !prosedur) return { isError: true, structured: { ok: false, error: 'Isi salah satu: name (tool), toolset, atau prosedur.' } };
  if (name) {
    const tool = hidden.has(name) ? undefined : getTool(name);
    const doc = tool && docForTool(name, hidden);
    if (!tool || !doc) return { isError: true, structured: { ok: false, error: `Tool '${name}' tidak ditemukan. Gunakan cari_tool.` } };
    return { isError: false, structured: { name, boleh_dipakai: allowedNames.has(name), markdown: doc, inputSchema: inputSchemaFor(tool) } };
  }
  if (!toolset && prosedur) {
    const open = openProcedures(hidden);
    const procedure = open.find((p) => p.id === prosedur);
    if (!procedure) return { isError: true, structured: { ok: false, error: `Prosedur '${prosedur}' tidak dikenal atau tidak tersedia. Pilihan: ${open.map((p) => p.id).join(', ') || 'tidak ada'}.` } };
    const closed = procedure.tools.filter((t) => !allowedNames.has(t) && !hidden.has(t));
    return { isError: false, structured: { prosedur, judul: procedure.title, markdown: docForProcedure(prosedur, hidden), ...(closed.length ? { tool_tidak_diizinkan: closed } : {}) } };
  }
  const doc = docForToolset(toolset as string, hidden);
  if (!doc) return { isError: true, structured: { ok: false, error: `Toolset '${toolset}' tidak dikenal atau tidak tersedia. Pilihan: ${openToolsets(hidden).join(', ')}.` } };
  return { isError: false, structured: { toolset, markdown: doc } };
}

export function whoami(actor: ActorContext, tokenName: string, allowed: AllowedTool[], identityPrompt?: string, groupLimited = false): MetaResult {
  const effective = effectiveUserTier(actor.airaTier, actor.groupFloor, actor.maxTier);
  return {
    isError: false,
    structured: {
      actor: { id: actor.id, nama: actor.fullName, email: actor.email, role: actor.role, jabatan: actor.airaJabatan },
      aira: {
        level: actor.airaTier,
        level_efektif: effective,
        lantai_grup: actor.groupFloor,
        arti: groupLimited ? GROUP_MEANING : tierMeaning(effective, actor.groupFloor),
      },
      channel: actor.channel,
      ref: actor.ref ?? null,
      token: tokenName,
      ...(actor.maxTier || actor.toolsets?.length ? { batas_token: { level: actor.maxTier ?? null, toolset: actor.toolsets ?? [] } } : {}),
      identitas_dari: actor.viaAssertion ? 'actor_assertion' : actor.channel === CLOUD_CHANNEL ? 'sambungan_cloud' : 'aktor_default_token',
      toolset: summarizeToolsets(allowed),
      total_tool: allowed.length,
      ...(identityPrompt ? { identity_prompt: identityPrompt } : {}),
    },
  };
}
