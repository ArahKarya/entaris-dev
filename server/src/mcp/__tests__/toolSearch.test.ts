import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { getTool, listTools } from '../../ai/registry';
import { cariTool, dokumenTool } from '../meta';
import { toMcpTool } from '../schema';
import { CONCEPTS_OF_WORD, STOP } from '../toolSearchWords';
import type { AllowedTool } from '../toolAccess';
import type { EffectiveTool } from '../../ai/types';
import {
  EVERY_TENTH_TOOL, KNOWN_MISSES, MORE_REQUESTS, PASSIVE_AND_DELETE, THIRD_BATCH, TUNING_REQUESTS, type SearchRequest,
} from './fixtures/toolSearchRequests';
import { HELD_OUT_REQUESTS } from './fixtures/toolSearchHeldOut';

const TUNED = [...TUNING_REQUESTS, ...MORE_REQUESTS, ...THIRD_BATCH, ...EVERY_TENTH_TOOL, ...PASSIVE_AND_DELETE];

/** Every registry tool, as an Admin at level Langsung sees them. */
const ALL: AllowedTool[] = listTools().map((t) => ({
  tool: { ...t, tier: 'auto', source: 'registry' } as EffectiveTool,
  pinned: false,
  decision: 'execute',
}));

interface Found { total: number; tools: Array<{ name: string; risk: string }>; hint?: string }
const search = (args: Record<string, unknown>) => cariTool(ALL, args).structured as unknown as Found;
const names = (query: string, limit = 5): string[] => search({ query, limit }).tools.map((t) => t.name);

const missed = (requests: SearchRequest[]) =>
  requests.filter((r) => !names(r.query).some((n) => r.tools.includes(n))).map((r) => r.query);

describe('cari_tool: the right tool in the first five', () => {
  it('the first 60 requests are 40 for tuning and 20 held out; all are unique and name real tools', () => {
    expect([TUNING_REQUESTS.length, HELD_OUT_REQUESTS.length]).toEqual([40, 20]);
    const all = [...TUNED, ...HELD_OUT_REQUESTS];
    expect(new Set(all.map((r) => r.query)).size).toBe(all.length);
    expect(all.flatMap((r) => r.tools).filter((n) => !getTool(n))).toEqual([]);
  });

  it.each(KNOWN_MISSES)('"$query"', ({ query, tools }) => {
    expect(names(query).filter((n) => tools.includes(n)).length).toBeGreaterThan(0);
  });

  it.each([
    ['first 40', TUNING_REQUESTS], ['more', MORE_REQUESTS], ['third batch', THIRD_BATCH], ['every tenth tool', EVERY_TENTH_TOOL],
  ])('at least 9 of 10 of the tuning requests: %s', (_name, requests) => {
    expect(missed(requests).length).toBeLessThanOrEqual(requests.length / 10);
  });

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

  // Counts only, so that a run does not show which held-out requests were missed.
  const heldOutFound = () => HELD_OUT_REQUESTS.length - missed(HELD_OUT_REQUESTS).length;

  it('the held-out score does not drop below what was reached: 12 of 20', () => {
    expect(heldOutFound()).toBeGreaterThanOrEqual(12);
  });

  // OPEN GATE, not accepted: the plan asks for 18 of 20. `fails` keeps the bar where the plan put it and
  // turns red once it is reached; make it a plain `it` then.
  it.fails('OPEN GATE: at least 18 of the 20 held-out requests', () => {
    expect(heldOutFound()).toBeGreaterThanOrEqual(18);
  });
});

describe('the held-out requests stay held out', () => {
  const plain = (s: string) => ` ${s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ')} `;
  const repo = join(__dirname, '../../../..');
  const read = (...path: string[]) => readFileSync(join(repo, ...path), 'utf8');
  const screens = ['id', 'en'].flatMap((l) =>
    readdirSync(join(repo, 'client/src/locales', l)).map((f) => read('client/src/locales', l, f)));

  it('no word of the search comes from a held-out request alone', () => {
    const sources = plain([
      ...TUNED.map((r) => r.query), read('server/src/ai/aira-tool-router.json'), read('docs/ai-tools/GLOSARIUM.md'), ...screens,
    ].join(' '));
    const heldOut = HELD_OUT_REQUESTS.map((r) => plain(r.query));
    const leaked = [...CONCEPTS_OF_WORD.keys(), ...STOP].filter((w) => heldOut.some((q) => q.includes(` ${w} `)) && !sources.includes(` ${w} `));
    expect(leaked).toEqual([]);
  });

  it('the two batches written after the first score ask for other tools', () => {
    const asked = new Set(HELD_OUT_REQUESTS.flatMap((r) => r.tools));
    expect([...MORE_REQUESTS, ...THIRD_BATCH].flatMap((r) => r.tools).filter((n) => asked.has(n))).toEqual([]);
  });
});

describe('cari_tool: how it searches', () => {
  it('a tool name finds that tool first, also half a name', () => {
    for (const name of ['so_submit', 'pi_match_preview', 'kas_draft_posting']) expect(names(name)[0]).toBe(name);
    expect(names('payreq').every((n) => n.startsWith('payreq_'))).toBe(true);
    expect(names('penyusut').every((n) => n.startsWith('fa_'))).toBe(true);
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
