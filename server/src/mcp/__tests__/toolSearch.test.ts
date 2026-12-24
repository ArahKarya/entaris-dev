import { describe, it, expect } from 'vitest';
import { getTool, listTools } from '../../ai/registry';
import { cariTool, dokumenTool } from '../meta';
import { toMcpTool } from '../schema';
import { TOOL_HINTS } from '../toolSearchHints';
import { repaired, requestOf } from '../toolSearchText';
import type { AllowedTool } from '../toolAccess';
import type { EffectiveTool } from '../../ai/types';
import {
  EVERY_TENTH_TOOL, FORMER_HELD_OUT, KNOWN_MISSES, MORE_REQUESTS, PASSIVE_AND_DELETE, THIRD_BATCH, TUNING_REQUESTS, type SearchRequest,
} from './fixtures/toolSearchRequests';
import { BLIND_FIRST_SCORE, BLIND_REQUESTS, RARE_FIRST_SCORE, RARE_TOOL_REQUESTS } from './fixtures/toolSearchBlind';
import { SHORT_REQUESTS } from './fixtures/toolSearchShort';
import { SPOKEN_REQUESTS } from './fixtures/toolSearchSpoken';
import { STORY_REQUESTS } from './fixtures/toolSearchStories';

/** The 60 requests of the plan. */
const FIRST_SIXTY = [...TUNING_REQUESTS, ...FORMER_HELD_OUT];
const BATCHES: Record<string, SearchRequest[]> = {
  more: MORE_REQUESTS, third: THIRD_BATCH, 'every tenth tool': EVERY_TENTH_TOOL, ...SHORT_REQUESTS, ...SPOKEN_REQUESTS, ...STORY_REQUESTS,
};
const TUNED = [...FIRST_SIXTY, ...PASSIVE_AND_DELETE, ...Object.values(BATCHES).flat()];

/** Every registry tool, as an Admin at level Langsung sees them. */
const ALL: AllowedTool[] = listTools().map((t) => ({
  tool: { ...t, tier: 'auto', source: 'registry' } as EffectiveTool,
  pinned: false,
  decision: 'execute',
}));

interface Found { total: number; tools: Array<{ name: string; risk: string }>; hint?: string }
const search = (args: Record<string, unknown>) => cariTool(ALL, args).structured as unknown as Found;
const names = (query: string, limit = 5): string[] => search({ query, limit }).tools.map((t) => t.name);

/** A hundred searches, or the first one, which reads the whole registry, on a busy machine. */
const SLOW = 30_000;

const missed = (requests: SearchRequest[]) =>
  requests.filter((r) => !names(r.query).some((n) => r.tools.includes(n))).map((r) => r.query);

describe('cari_tool: the right tool in the first five', () => {
  it('every request is there once and names real tools', () => {
    expect(FIRST_SIXTY.length).toBe(60);
    expect(BLIND_REQUESTS.length).toBe(40);
    expect(RARE_TOOL_REQUESTS.length).toBe(30);
    const every = [...TUNED, ...BLIND_REQUESTS, ...RARE_TOOL_REQUESTS];
    const queries = every.map((r) => r.query);
    expect(queries.filter((q, i) => queries.indexOf(q) !== i)).toEqual([]);
    expect(every.flatMap((r) => r.tools).filter((n) => !getTool(n))).toEqual([]);
  });

  it.each(KNOWN_MISSES)('"$query"', ({ query, tools }) => {
    expect(names(query).filter((n) => tools.includes(n)).length).toBeGreaterThan(0);
  }, SLOW);

  // The only measures of how well the search does (the plan asks for 90%): nobody tuned on these. When one
  // fails, repair the general rule and leave these sentences out of it.
  it.each([
    ['everyday', BLIND_REQUESTS, BLIND_FIRST_SCORE],
    ['rarely used tools', RARE_TOOL_REQUESTS, RARE_FIRST_SCORE],
  ] as const)('blind requests, %s: no fewer than at first sight', (_name, requests, firstScore) => {
    const lost = missed([...requests]);
    expect(requests.length - lost.length, lost.join('; ')).toBeGreaterThanOrEqual(firstScore);
  }, SLOW);

  // All that follow were used for tuning, so they guard against a step back and nothing more.
  it('at least 57 of the first 60 requests', () => {
    const lost = missed(FIRST_SIXTY);
    expect(lost.length, lost.join('; ')).toBeLessThanOrEqual(3);
  }, SLOW);

  it.each(Object.entries(BATCHES))('at least 93%% of the batch "%s"', (_name, requests) => {
    const lost = missed(requests);
    expect(lost.length, lost.join('; ')).toBeLessThanOrEqual(requests.length * 0.07);
  }, SLOW);

  it.each(PASSIVE_AND_DELETE)('"$query" puts the tool that does it first', ({ query, tools }) => {
    expect(names(query)[0]).toBe(tools[0]);
  });

  it('"disetujui" can mean approve it or pay what was approved: both are offered', () => {
    expect(names('pengajuan dana disetujui')).toEqual(expect.arrayContaining(['payreq_approve', 'payreq_pay']));
  });

  it.each(['invoice penjualan yang sudah dibatalkan', 'invoice penjualan yang dibatalkan', 'cancelled sales invoices'])(
    '"%s" asks which ones were cancelled, not to cancel one', (query) => {
      expect(names(query)).toContain('si_list');
      expect(names(query)[0]).not.toMatch(/_cancel$/);
    });
});

describe('cari_tool: how it reads a request', () => {
  it.each([
    ['tolong batalin SJ kemarin', ['cancel', 'delivery_note']],
    ['pembelian', ['purchase']], // not "pembeli"
    ['belum juga dibayar', ['unpaid']],
    ['invoice yang sudah dibatalkan', ['invoice', 'cancelled']],
    ['siapa yang mengubah invoice', ['read', 'audit', 'invoice']],
    ['kirim pesanan yang belum dikirim', ['send', 'order', 'sent']],
    ['cetak invoice buat pelanggan', ['download', 'invoice', 'customer']],
  ])('"%s"', (query, concepts) => {
    expect(requestOf(query)).toEqual(concepts);
  });

  it.each([
    ['the customer decides on a quotation', 'pelanggan keberatan dengan harganya', ['reject', 'quotation', 'customer']],
    ['a list of what was decided stays a list', 'penawaran yang sudah ditolak pelanggan', ['quotation', 'rejected', 'customer']],
    ['the paper is wanted, not the person', 'kirim file invoice ke wa pelanggan', ['download', 'document', 'invoice', 'customer']],
    ['a photo to attach is no paper to pass on', 'lampirkan file invoice', ['upload', 'attachment', 'invoice']],
    ['the fields of a new record', 'tambah pelanggan baru, telepon 0812, NPWP 01', ['create', 'customer']],
    ['a contact is a record of its own', 'tambah nomor telepon pelanggan', ['create', 'phone', 'contact', 'customer']],
    ['what falls due, on our side', 'minggu depan harus bayar siapa saja', ['due', 'payable', 'schedule', 'read']],
    ['a payment to make is no question', 'transfer 5 juta ke supplier besok', ['transfer', 'juta', 'supplier', 'create']],
    ['goods that become other goods', '10 ton gabah jadi 6 ton beras', ['production', 'create']],
    ['goods that are bought together', 'beli 5 ton gabah dan 2 ton jagung', ['purchase', 'goods', 'create']],
    ['out of the register', 'mesin ini sudah tidak dipakai lagi', ['delete', 'update', 'machine']],
    ['broken is not out of use', 'mesin ini tidak bisa dipakai lagi', ['machine', 'apply']],
    ['a habit is no removal', 'pelanggan yang tidak pesan lagi', ['customer', 'order']],
    ['goods that ran out stay in the register', 'stok beras di gudang sudah tidak ada lagi', ['stock', 'goods', 'warehouse']],
    ['goods that got lost stay in the register', 'gula di gudang sudah hilang', ['goods', 'warehouse', 'hilang']],
    ['a period that must stay as it is', 'data bulan lalu jangan diubah', ['lock', 'period', 'update']],
    ['nobody may add to a period', 'jangan ada yang input transaksi bulan lalu', ['lock', 'period', 'update']],
    ['a purpose, not a complaint', 'supaya transaksi maret tidak bisa diedit', ['lock', 'period', 'update']],
    ['save it without posting', 'input produksi hari ini, jangan diposting dulu', ['create', 'production', 'draft']],
    ['a task that fails', 'tidak bisa buat surat jalan hari ini', ['create', 'delivery_note']],
    ['a change that fails', 'invoice bulan lalu tidak bisa diubah', ['invoice', 'update']],
    ['a question why', 'kenapa invoice bulan lalu tidak boleh diubah', ['read', 'invoice', 'boleh', 'update']],
  ])('%s: "%s"', (_rule, query, concepts) => {
    expect(requestOf(query)).toEqual(concepts);
  });

  it('fills in the task when the verb is missing: record, look at, or put right', () => {
    expect(requestOf('produksi 8 ton')).toContain('create');
    expect(requestOf('produksi bulan ini')).toContain('read');
    expect(requestOf('produksi salah')).toEqual(['production', 'update', 'cancel']);
  });

  it('repairs a typo, but leaves names and short words alone', () => {
    expect(['invoce', 'suplier', 'pnjualan', 'pembyaran', 'kendaran'].map(repaired)).toEqual(['invoice', 'supplier', 'penjualan', 'bayar', 'kendaraan']);
    expect(['makmur', 'sentosa', 'lestari', 'semarang', 'undangan', 'beras'].map(repaired).filter(Boolean)).toEqual([]);
  });

  it('every hint belongs to a tool that exists', () => {
    expect(Object.keys(TOOL_HINTS).filter((n) => !getTool(n))).toEqual([]);
  });
});

describe('cari_tool: how it searches', () => {
  it('a tool name finds that tool first, also half a name', () => {
    for (const name of ['so_submit', 'pi_match_preview', 'kas_draft_posting']) expect(names(name)[0]).toBe(name);
    expect(names('payreq').every((n) => n.startsWith('payreq_'))).toBe(true);
    expect(names('penyusut').every((n) => n.startsWith('fa_'))).toBe(true);
  });

  it.each(['draft', 'bulk'])('"%s" alone finds every tool with that word in its name, those first', (word) => {
    const named = listTools().map((t) => t.name).filter((n) => n.split('_').includes(word));
    expect(named.length).toBeGreaterThan(1);
    expect(names(word, named.length).sort()).toEqual([...named].sort());
  });

  it('a draft of a document is about that document', () => {
    expect(names('invoice draft bulan ini').slice(0, 2).sort()).toEqual(['pi_list', 'si_list']);
  });

  it('a word of a name that means nothing by itself still finds the tool', () => {
    expect(names('flow')).toContain('rpt_dash_cash_flow');
    expect(names('sheet')).toContain('rpt_balance_sheet');
  });

  it.each(['kas_draft', 'prod_draft'])('half a name with "draft": %s', (half) => {
    expect(names(half).every((n) => n.startsWith(half))).toBe(true);
  });

  it('"posting draft" offers the tools that post one', () => {
    expect(names('posting draft')).toEqual(expect.arrayContaining(['kas_draft_posting', 'prod_draft_post']));
  });

  it.each([
    ['input produksi hari ini, jangan diposting dulu', 'prod_draft_create'],
    ['tidak bisa buat surat jalan hari ini', 'do_create'],
    ['kenapa invoice bulan lalu tidak bisa diubah', 'si_list'],
  ])('"%s" is not a request to lock a period', (query, tool) => {
    expect(names(query)).toContain(tool);
    expect(names(query)).not.toContain('period_lock_set');
  });

  it('goods that ran out: look or restock, never delete', () => {
    const found = names('stok beras di gudang sudah tidak ada lagi');
    expect(found.filter((n) => /_delete$|_update$/.test(n))).toEqual([]);
  });

  it('whole words: "so" is the sales order, not a part of "reason" or "person"', () => {
    expect(names('so').every((n) => n.startsWith('so_'))).toBe(true);
  });

  it('Indonesian and English ask for the same thing; capitals and signs do not matter', () => {
    expect(names('batalkan invoice penjualan')[0]).toBe('si_cancel');
    expect(names('cancel sales invoice')[0]).toBe('si_cancel');
    expect(names('INVOICE  Penjualan!!')).toEqual(names('invoice penjualan'));
  });

  it('risk and toolset still narrow the search; without a query every tool stays', () => {
    const reads = search({ query: 'invoice penjualan', risk: 'read' }).tools;
    expect(reads[0].name).toMatch(/^si_/);
    expect(reads.every((t) => t.risk === 'read')).toBe(true);
    expect(search({}).total).toBe(ALL.length);
  });

  it('only the start of a very long request counts, and the answer says so', () => {
    const filler = 'zzzz '.repeat(200);
    const long = search({ query: `invoice penjualan ${filler} gudang`, limit: 5 });
    expect(long.tools.map((t) => t.name)).toEqual(names('invoice penjualan'));
    expect(long.total).toBe(search({ query: 'invoice penjualan' }).total);
    expect(long.hint).toContain('500');
    expect(search({ query: 'z'.repeat(5000) })).toMatchObject({ total: 0, hint: expect.stringContaining('500') });
    expect(search({ query: 'invoice penjualan' }).hint ?? '').not.toContain('500');
  });

  it('nothing found: says what to try, and common words alone find nothing', () => {
    expect(search({ query: 'undangan rapat' })).toMatchObject({ total: 0, tools: [], hint: expect.stringContaining('invoice penjualan') });
    expect(search({ query: 'yang ini saja' }).total).toBe(0);
  });
});

describe('dokumen_tool', () => {
  it('gives the same inputSchema as the full tools/list', () => {
    const differs = listTools().filter((t) => {
      const doc = dokumenTool({ name: t.name }, new Set()).structured;
      return JSON.stringify(doc.inputSchema) !== JSON.stringify(toMcpTool(t, 'execute').inputSchema);
    });
    expect(differs.map((t) => t.name)).toEqual([]);
    expect((dokumenTool({ name: 'si_create' }, new Set()).structured.inputSchema as { required: string[] }).required).toContain('partyId');
  });
});
