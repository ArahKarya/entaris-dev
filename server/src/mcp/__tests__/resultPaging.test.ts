import { describe, it, expect } from 'vitest';
import { formatHandlerResult } from '../resultFormat';
import { CURSOR_LISTS, splitPage, type ResultCall } from '../resultPaging';
import { sourceOf } from '../resultSource';
import { effectiveTools, getTool } from '../../ai/registry';

const tools = effectiveTools(new Map());
const answer = (name: string, args: Record<string, unknown>, data: unknown, max = 5_000) =>
  formatHandlerResult({ status: 200, ok: true, body: { kind: 'json', data } }, max, { tool: getTool(name)!, args } as ResultCall).structured as any;
const rows = (n: number, pad = 200) => Array.from({ length: n }, (_, i) => ({ id: i, pad: 'x'.repeat(pad) }));

describe('splitPage', () => {
  it('the next page starts right after the rows shown, for any offset and fit', () => {
    for (let offset = 0; offset <= 400; offset += 1) {
      for (const fit of [1, 2, 3, 6, 7, 12, 25, 31, 50]) {
        const s = splitPage(offset, fit);
        expect(s.rows).toBeGreaterThanOrEqual(1);
        expect(s.rows).toBeLessThanOrEqual(fit);
        expect(s.limit).toBeLessThanOrEqual(fit);
        expect((s.page - 1) * s.limit).toBe(offset + s.rows);
      }
    }
  });

  it('keeps every row that fits when the page can start there', () => {
    expect(splitPage(0, 25)).toEqual({ rows: 25, page: 2, limit: 25 });
    expect(splitPage(100, 25)).toEqual({ rows: 25, page: 6, limit: 25 });
    expect(splitPage(100, 12)).toEqual({ rows: 12, page: 15, limit: 8 });
  });
});

describe('follow-up arguments of a cut answer', () => {
  it('uses the type the tool publishes for page and limit', () => {
    const sc = answer('inv_items_list', {}, { data: rows(100), total: 100, page: 1, limit: 100 });
    expect(sc.ulangi_dengan).toEqual({ page: '2', limit: '12' });
  });

  it('a paged tool that answered without page numbers starts again at page 1', () => {
    const bare = answer('ga_asset_list', {}, rows(100));
    expect(bare).toMatchObject({ complete: false, truncated: { shown: 12, total: 100 }, ulangi_dengan: { page: 1, limit: 12, paginated: '1' } });
    expect(answer('cdep_list', { partyId: 'p' }, rows(100)).ulangi_dengan).toEqual({ page: 1, limit: 12 });
  });

  it('a cursor list repeats the same position with fewer rows, never the cursor after the cut rows', () => {
    const sc = answer('rpt_ledger_detail', { accountId: 'a', cursor: 'here' }, { entries: rows(100), truncated: true, nextCursor: 'far' });
    expect(sc).toMatchObject({ complete: false, ulangi_dengan: { cursor: 'here', limit: 12 }, data: { nextCursor: 'far' } });
    expect(answer('rpt_ledger_book', {}, { accounts: rows(100), nextAccountCursor: 'far' }).ulangi_dengan).toEqual({ accountLimit: 12 });
    expect(sc.truncated.notice).toContain('muncul lagi');
    expect(tools.filter((t) => t.params?.some((p) => /cursor/i.test(p.name))).map((t) => t.name).sort()).toEqual(Object.keys(CURSOR_LISTS).sort());
  });

  it('a full page of a cursor list names the next cursor and keeps the size; the last page names nothing', () => {
    const page = (name: string, args: Record<string, unknown>, data: unknown) => answer(name, args, data).ulangi_dengan;
    expect(page('rpt_ledger_detail', { accountId: 'a', cursor: 'here', limit: 3 }, { entries: rows(3), truncated: true, nextCursor: 'far' })).toEqual({ cursor: 'far', limit: 3 });
    expect(page('rpt_ledger_book', {}, { accounts: rows(3), truncated: true, nextAccountCursor: 'far' })).toEqual({ accountCursor: 'far' });
    expect(page('recon_get', { id: 'r', limit: 3 }, { items: [], unmatchedLedgerEntries: rows(3), unmatchedNextCursor: 'far' })).toEqual({ cursor: 'far', limit: 3 });
    expect(page('rpt_ledger_detail', { accountId: 'a', limit: 3 }, { entries: rows(3), truncated: false, nextCursor: null })).toBeUndefined();
  });

  it('a reconciliation is cut in its book entries, which its cursor pages; statement lines only when they alone are too long', () => {
    const entries = answer('recon_get', { id: 'r' }, { items: rows(5), unmatchedLedgerEntries: rows(100), unmatchedNextCursor: 'far' });
    expect(entries).toMatchObject({ complete: false, truncated: { field: 'unmatchedLedgerEntries', shown: 12, total: 100 }, ulangi_dengan: { limit: 12 } });
    expect(entries.data.items).toHaveLength(5);
    // The statement lines have no pages: the notice says so, and the entries still read on.
    const lines = answer('recon_get', { id: 'r', limit: 2 }, { items: rows(100), unmatchedLedgerEntries: rows(2), unmatchedNextCursor: 'far' });
    expect(lines).toMatchObject({ complete: false, truncated: { field: 'items' }, ulangi_dengan: { cursor: 'far', limit: 2 } });
    expect(lines.truncated.notice).toContain('tidak bisa dibaca lewat tool ini');
    expect(answer('recon_get', { id: 'r' }, { items: rows(100), unmatchedLedgerEntries: [], unmatchedNextCursor: null })).not.toHaveProperty('ulangi_dengan');
  });

  it('a tool without pages gets no page advice, only filters it has', () => {
    const paged = (n: string) => tools.find((t) => t.name === n)!.params?.some((p) => p.name === 'page');
    for (const tool of tools.filter((t) => t.risk === 'read' && !paged(t.name) && !CURSOR_LISTS[t.name])) {
      const sc = answer(tool.name, {}, rows(100));
      expect(sc.complete, tool.name).toBe(false);
      expect(sc, tool.name).not.toHaveProperty('ulangi_dengan');
      expect(sc.truncated.notice, tool.name).not.toMatch(/\bpage\b|\blimit\b|cursor|ulangi_dengan/);
      const named = /dengan filter: (.*)\.$/.exec(sc.truncated.notice)?.[1].split(', ') ?? [];
      const own = new Set((tool.params ?? []).map((p) => p.name));
      expect(named.filter((n) => !own.has(n)), tool.name).toEqual([]);
    }
    expect(answer('rpt_profit_loss', {}, rows(100)).truncated.notice).toContain('persempit dengan filter: startDate, endDate.');
  });

  it('never suggests running a write again', () => {
    const sc = answer('party_create', {}, { data: rows(100), total: 300, page: 1, limit: 100 });
    expect(sc).not.toHaveProperty('ulangi_dengan');
    expect(sc.truncated.notice).toContain('Jangan ulangi panggilan ini');
    const full = answer('party_create', {}, { data: rows(3), total: 300, page: 1, limit: 3 });
    expect(full).not.toHaveProperty('ulangi_dengan');
  });

  it('one oversized row is shown whole and is not reported as cut', () => {
    const sc = answer('po_list', { limit: 1 }, { data: rows(1, 9_000), total: 2, page: 1, limit: 1 });
    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('complete');
    expect(sc.ulangi_dengan).toEqual({ page: 2, limit: 1 });
  });
});

describe('source marker', () => {
  it('outside text: inquiries, what is built on them, and where they are copied to', () => {
    const outside = tools.filter((t) => t.risk === 'read' && sourceOf(t) === 'luar').map((t) => t.name);
    expect(outside).toEqual(expect.arrayContaining(['inq_list', 'inq_get', 'crm_followup_list', 'crm_party_overview', 'crm_activity_list', 'notif_list',
      'audit_list', 'audit_get', 'party_search', 'party_get', 'search_global']));
    for (const name of ['po_list', 'coa_list', 'crm_settings_get', 'chat_ambil_sesi']) expect(outside).not.toContain(name);
  });

  it('is left out when the answer holds no text', () => {
    expect(answer('coa_list', {}, { count: 3, ok: true, none: null })).not.toHaveProperty('sumber');
    expect(answer('coa_list', {}, { name: 'Kas' }).sumber).toBe('data_bisnis');
  });
});
