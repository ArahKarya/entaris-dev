import { describe, it, expect } from 'vitest';
import { getTool, listTools } from '../../ai/registry';
import { cariTool } from '../meta';
import type { AllowedTool } from '../toolAccess';
import type { EffectiveTool } from '../../ai/types';
import { KNOWN_MISSES, TUNING_REQUESTS, type SearchRequest } from './fixtures/toolSearchRequests';
import { HELD_OUT_REQUESTS } from './fixtures/toolSearchHeldOut';

/** Every registry tool, as an Admin at level Langsung sees them. */
const ALL: AllowedTool[] = listTools().map((t) => ({
  tool: { ...t, tier: 'auto', source: 'registry' } as EffectiveTool,
  pinned: false,
  decision: 'execute',
}));

const names = (query: string, limit = 5): string[] =>
  (cariTool(ALL, { query, limit }).structured as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

const missed = (requests: SearchRequest[]) =>
  requests.filter((r) => !names(r.query).some((n) => r.tools.includes(n))).map((r) => r.query);

describe('cari_tool: the right tool in the first five', () => {
  it('the requests are 40 for tuning and 20 held out, without overlap, and name real tools', () => {
    expect([TUNING_REQUESTS.length, HELD_OUT_REQUESTS.length]).toEqual([40, 20]);
    const all = [...TUNING_REQUESTS, ...HELD_OUT_REQUESTS];
    expect(new Set(all.map((r) => r.query)).size).toBe(60);
    expect(all.flatMap((r) => r.tools).filter((n) => !getTool(n))).toEqual([]);
  });

  it.each(KNOWN_MISSES)('"$query"', ({ query, tools }) => {
    expect(names(query).filter((n) => tools.includes(n)).length).toBeGreaterThan(0);
  });

  it('at least 36 of the 40 tuning requests', () => {
    expect(missed(TUNING_REQUESTS).length).toBeLessThanOrEqual(4);
  });

  it('at least 18 of the 20 held-out requests', () => {
    expect(HELD_OUT_REQUESTS.length - missed(HELD_OUT_REQUESTS).length).toBeGreaterThanOrEqual(18);
  });
});
