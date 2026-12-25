// Meta tool MCP: cari_tool, dokumen_tool, whoami (+ panggil_tool untuk mode ringkas).
// Hanya membaca registry/katalog — tidak menyentuh data bisnis.

import { TOOLSETS } from '../ai/types';
import { summarizeToolsets, tierMeaning } from '../ai/identityBlock';
import { effectiveUserTier } from './policy';
import { docForProcedure, docForTool, docForToolset, listProcedures } from './catalogDocs';
import type { AllowedTool } from './toolAccess';
import type { ActorContext } from './context';
import type { McpToolDef } from './schema';

export const META_TOOL_NAMES = ['cari_tool', 'dokumen_tool', 'whoami', 'pratinjau_tool', 'panggil_tool'] as const;
export type MetaToolName = (typeof META_TOOL_NAMES)[number];
export const isMetaTool = (n: string): n is MetaToolName => (META_TOOL_NAMES as readonly string[]).includes(n);

const ro = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

export function metaToolDefs(compact: boolean): McpToolDef[] {
  const procedures = listProcedures();
  const defs: McpToolDef[] = [
    {
      name: 'cari_tool',
      description: 'Cari tool Entaris yang boleh Anda pakai berdasarkan kata kunci / toolset / risk. Mulai dari sini bila belum tahu nama tool-nya. Hasil menyertakan tier (langsung / persetujuan) dan argumen wajib.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Kata kunci (nama, deskripsi, modul), mis. "invoice penjualan".' },
          toolset: { type: 'string', enum: [...TOOLSETS], description: 'Batasi ke satu toolset.' },
          risk: { type: 'string', enum: ['read', 'write', 'critical'], description: 'Batasi ke tingkat risiko.' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maksimal hasil (default 20).' },
        },
      },
      annotations: ro('Cari tool'),
    },
    {
      name: 'dokumen_tool',
      description: 'Ambil dokumentasi (markdown) satu tool (parameter, contoh, efek pembukuan) satu toolset (alur bisnis), atau satu prosedur: langkah sebuah pekerjaan dari awal sampai akhir (tool berurutan, asal tiap ID, siapa menyetujui, cara melanjutkan dan membatalkan). Baca sebelum memakai tool write/critical yang belum dikenal.',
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
      description: 'Siapa Anda bertindak sebagai: user Entaris, jabatan AIRA, level akses (read/standard/direct), channel, dan toolset yang boleh dipakai. Hasil menyertakan identity_prompt (blok identitas siap pakai). Panggil di awal percakapan untuk menyesuaikan persona dan batasan.',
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
  return defs;
}

export interface MetaResult {
  structured: Record<string, unknown>;
  isError: boolean;
}

const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function cariTool(allowed: AllowedTool[], args: Record<string, unknown>): MetaResult {
  const q = typeof args.query === 'string' ? args.query.toLowerCase().trim() : '';
  const toolset = typeof args.toolset === 'string' ? args.toolset : undefined;
  const risk = typeof args.risk === 'string' ? args.risk : undefined;
  const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));
  const words = q.split(/\s+/).filter(Boolean);

  const scored = allowed
    .filter((a) => (!toolset || a.tool.toolset === toolset) && (!risk || a.tool.risk === risk))
    .map((a) => {
      const name = a.tool.name.toLowerCase();
      const hay = `${a.tool.desc} ${a.tool.module} ${a.tool.toolset ?? ''} ${a.tool.group}`.toLowerCase();
      const score = words.length === 0 ? 1 : words.reduce((s, w) => s + (name.includes(w) ? 3 : 0) + (hay.includes(w) ? 1 : 0), 0);
      return { a, score };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score || x.a.tool.name.localeCompare(y.a.tool.name));

  return {
    isError: false,
    structured: {
      total: scored.length,
      shown: Math.min(limit, scored.length),
      tools: scored.slice(0, limit).map(({ a }) => ({
        name: a.tool.name,
        toolset: a.tool.toolset,
        risk: a.tool.risk,
        tier: a.decision === 'queue' || a.awaitsDocument ? 'persetujuan' : 'langsung',
        desc: short(a.tool.desc),
        wajib: (a.tool.params ?? []).filter((p) => p.required).map((p) => p.name),
      })),
      ...(scored.length > limit ? { hint: `Ada ${scored.length - limit} hasil lagi; persempit query/toolset/risk.` } : {}),
    },
  };
}

export function dokumenTool(args: Record<string, unknown>, allowedNames: Set<string>): MetaResult {
  const name = typeof args.name === 'string' ? args.name : undefined;
  const toolset = typeof args.toolset === 'string' ? args.toolset : undefined;
  const prosedur = typeof args.prosedur === 'string' ? args.prosedur : undefined;
  if (!name && !toolset && !prosedur) return { isError: true, structured: { ok: false, error: 'Isi salah satu: name (tool), toolset, atau prosedur.' } };
  if (name) {
    const doc = docForTool(name);
    if (!doc) return { isError: true, structured: { ok: false, error: `Tool '${name}' tidak ditemukan. Gunakan cari_tool.` } };
    return { isError: false, structured: { name, boleh_dipakai: allowedNames.has(name), markdown: doc } };
  }
  if (!toolset && prosedur) {
    const procedure = listProcedures().find((p) => p.id === prosedur);
    if (!procedure) return { isError: true, structured: { ok: false, error: `Prosedur '${prosedur}' tidak dikenal. Pilihan: ${listProcedures().map((p) => p.id).join(', ') || 'tidak ada di instalasi ini'}.` } };
    const closed = procedure.tools.filter((t) => !allowedNames.has(t));
    return { isError: false, structured: { prosedur, judul: procedure.title, markdown: docForProcedure(prosedur), ...(closed.length ? { tool_tidak_diizinkan: closed } : {}) } };
  }
  const doc = docForToolset(toolset as string);
  if (!doc) return { isError: true, structured: { ok: false, error: `Toolset '${toolset}' tidak dikenal. Pilihan: ${TOOLSETS.join(', ')}.` } };
  return { isError: false, structured: { toolset, markdown: doc } };
}

export function whoami(actor: ActorContext, tokenName: string, allowed: AllowedTool[], identityPrompt?: string): MetaResult {
  const effective = effectiveUserTier(actor.airaTier, actor.groupFloor, actor.maxTier);
  return {
    isError: false,
    structured: {
      actor: { id: actor.id, nama: actor.fullName, email: actor.email, role: actor.role, jabatan: actor.airaJabatan },
      aira: {
        level: actor.airaTier,
        level_efektif: effective,
        lantai_grup: actor.groupFloor,
        arti: tierMeaning(effective, actor.groupFloor),
      },
      channel: actor.channel,
      ref: actor.ref ?? null,
      token: tokenName,
      ...(actor.maxTier || actor.toolsets?.length ? { batas_token: { level: actor.maxTier ?? null, toolset: actor.toolsets ?? [] } } : {}),
      identitas_dari: actor.viaAssertion ? 'actor_assertion' : 'aktor_default_token',
      toolset: summarizeToolsets(allowed),
      total_tool: allowed.length,
      ...(identityPrompt ? { identity_prompt: identityPrompt } : {}),
    },
  };
}
