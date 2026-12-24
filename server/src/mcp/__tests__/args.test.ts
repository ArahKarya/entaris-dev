/** Names and empty values of a tool's arguments (mcp/args.ts), on the real registry. */
import { describe, expect, it } from 'vitest';
import { getTool } from '../../ai/registry';
import type { ToolParam } from '../../ai/types';
import { clearIssues, clearedText, ignoredArgs, toolShape, unknownArgs } from '../args';

const names = (tool: string, args: Record<string, unknown>) => unknownArgs(getTool(tool)!, args).map((a) => a.nama);
const hint = (tool: string, args: Record<string, unknown>) => unknownArgs(getTool(tool)!, args)[0].keterangan;

describe('unknownArgs', () => {
  it('names what the tool does not know, with the param that was probably meant', () => {
    for (const [tool, wrong, right] of [
      ['party_update', 'telepon', 'phone'], ['si_update', 'due_date', 'dueDate'], ['si_update', 'dueDat', 'dueDate'], ['si_list', 'customerId', 'partyId'],
      ['je_list', 'start', 'startDate'], ['pay_record', 'proformaInvoice', 'proformaInvoiceId'],
    ]) expect(hint(tool, { [wrong]: 'x' }), `${tool}.${wrong}`).toBe(`Tidak dikenal tool ini. Mungkin maksudnya ${right}.`);
    expect(hint('si_update', { warna: 'x' })).toContain('dokumen_tool(name="si_update")');
    expect(hint('si_update', { jatuhTempo: 'x', dueDate: '2607-01-01' })).not.toContain('maksudnya'); // the right one is filled
  });

  it('keeps quiet about arguments of the layer, names the route reads, and rows that take any column', () => {
    expect(names('si_update', { idempotencyKey: 'k', sudahDicek: true, kosongkan: ['dueDate'] })).toEqual([]);
    expect(names('rpt_aging', { date: '2607-01-01' })).toEqual([]);
    expect(names('kas_draft_tambah_baris', { rows: [{ kolomApaPun: 1 }] })).toEqual([]);
    expect(names('je_create', { kosongkan: ['narration'] })).toEqual(['kosongkan']);
    expect(names('gmr_summary', { status: 'SUBMITTED' })).toEqual(['status']); // its route counts every status
  });

  it('looks into rows, names each path once and stays short', () => {
    expect(names('je_create', { items: [{ akun: 1 }, { akun: 2, debit: 3 }, 'bukan baris'] })).toEqual(['items[].akun']);
    const many = Object.fromEntries(Array.from({ length: 50 }, (_v, i) => [`${'x'.repeat(100)}${i}`, 1]));
    expect(names('je_create', many).length).toBeLessThanOrEqual(20);
  });

  it('does the same work for twenty wrong names as for thousands, also in rows', () => {
    const lookups = (args: Record<string, unknown>) => {
      let reads = 0;
      const param = (name: string, fields?: ToolParam[]): ToolParam => ({ in: 'body', type: 'any', required: false, get name() { reads += 1; return name; }, ...(fields ? { fields } : {}) });
      const found = unknownArgs({ name: 'uji', params: [param('dueDate'), param('items', [param('description')])] }, args);
      expect(found).toHaveLength(20);
      return reads;
    };
    const wrong = (n: number) => Object.fromEntries(Array.from({ length: n }, (_v, i) => [`zqxjk${i}`, 1]));
    expect(lookups(wrong(20_000))).toBe(lookups(wrong(20)));
    expect(lookups({ items: [wrong(20_000), wrong(20_000)] })).toBe(lookups({ items: [wrong(20)] }));
  });
});

describe('ignoredArgs, kosongkan and toolShape', () => {
  it('names empty values of a write, not of a read, and not of what is cleared', () => {
    const args = { id: 'i', phone: null, email: '', name: null, kosongkan: ['email'] };
    expect(ignoredArgs(getTool('party_update')!, args).map((a) => a.nama)).toEqual(['name', 'phone']);
    expect(ignoredArgs(getTool('si_list')!, { status: null, partyId: '' })).toEqual([]);
  });

  it('kosongkan that cannot be carried out is an issue; null or nothing in it is not', () => {
    const tool = getTool('party_update')!;
    for (const wrong of ['email', [1], ['name'], { email: true }]) expect(clearIssues(tool, { kosongkan: wrong }), JSON.stringify(wrong)).toHaveLength(1);
    expect(clearIssues(tool, { kosongkan: ['email'], email: 'a@b.c' })).toHaveLength(1);
    expect(clearIssues(tool, { kosongkan: Array.from({ length: 5000 }, (_v, i) => `x${i}`) })).toHaveLength(20);
    for (const right of [null, '', [], ['email', 'phone']]) expect(clearIssues(tool, { kosongkan: right })).toEqual([]);
    expect(clearedText(tool, { kosongkan: ['taxId', 'phone'] })).toBe(' (dikosongkan: telepon, NPWP)');
  });

  it('the shape follows the handler and what the params accept, not their texts', () => {
    const tool = getTool('si_update')!;
    const params = tool.params!;
    expect(toolShape({ ...tool, params: params.map((p) => ({ ...p, description: 'lain' })) })).toBe(toolShape(tool));
    expect(toolShape({ ...tool, handler: 'PUT /api/lain/:id' })).not.toBe(toolShape(tool));
    expect(toolShape({ ...tool, params: params.map((p) => ({ ...p, required: true })) })).not.toBe(toolShape(tool));
  });
});
