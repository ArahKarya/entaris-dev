// Procedures per job and guide coverage (plan step 13, PR-13.D2): an agent follows these texts literally,
// so every tool, argument and field they name must exist, and no write tool may be left without a word.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadGeneratorInput } from '../catalog/docsGenerator';
import { serverRoot } from '../catalog/inventoryRoutes';
import { matchDenylist } from '../catalog/denylist';
import { proceduresOf } from '../catalog/procedures';
import { listTools } from '../registry';
import type { ToolDef, ToolParam } from '../types';
import { docForProcedure, listProcedures } from '../../mcp/catalogDocs';
import { dokumenTool, metaToolDefs } from '../../mcp/meta';
import { toolClass } from '../../mcp/toolPolicy';

const input = loadGeneratorInput();
const tools = new Map(listTools().map((t) => [t.name, t]));
const procedures = proceduresOf(input);
const codesIn = (text: string): string[] => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);

/** Names in the texts that are no tool: arguments and answer fields of the MCP layer, values of an argument. */
const LAYER_WORDS = new Set(['needs_check', 'pending_approval', 'diteruskan_ke_persetujuan', 'periksa_dengan']);
const paramNames = (params: ToolParam[] = []): string[] => params.flatMap((p) => [p.name, ...(p.enum ?? []), ...paramNames(p.fields)]);
const wordsOf = (t: ToolDef): string[] => [
  ...paramNames(t.params), ...`${t.outputSummary ?? ''} ${t.desc} ${(t.params ?? []).map((p) => p.description).join(' ')}`.split(/[^A-Za-z0-9_]+/),
];
/** camelCase or snake_case: a name from the system, not a word. */
const isName = (word: string): boolean => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(word) || /^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(word);
/** Columns of a document that no output summary spells out, checked by hand. */
const COLUMNS = new Set(['documentId', 'grandTotal']);

describe('procedures', () => {
  it('there are ten, each with the same parts and a readable length', () => {
    expect(procedures.map((p) => p.id)).toEqual([
      'beli-barang', 'jual-barang', 'retur-dan-koreksi', 'produksi', 'opname', 'buku-kas', 'pengajuan-dana', 'kasbon', 'rekonsiliasi', 'akhir-bulan',
    ]);
    for (const p of procedures) {
      const parts = [...p.markdown.matchAll(/^\*\*(.+?)\*\*$/gm)].map((m) => m[1]);
      expect(parts, p.id).toEqual(['Urutan', 'Persetujuan', 'Cara lanjut', 'Membatalkan', 'Berlaku untuk setiap langkah']);
      expect(p.markdown.length, p.id).toBeLessThan(6_500);
      expect(p.summary.length, p.id).toBeGreaterThan(20);
    }
  });

  it('every tool they name exists and is on; so does every argument and field', () => {
    for (const p of procedures) {
      expect(p.tools.length, p.id).toBeGreaterThan(4);
      const known = new Set([...LAYER_WORDS, ...COLUMNS, 'idempotencyKey', 'menggantikan', 'approvalId', 'sudahDicek']);
      for (const name of p.tools) {
        const tool = tools.get(name);
        expect(tool?.enabled, `${p.id}: ${name}`).toBe(true);
        wordsOf(tool!).forEach((w) => known.add(w));
      }
      const words = codesIn(p.markdown).flatMap((c) => c.split(/[^A-Za-z0-9_]+/)).filter(isName);
      expect(words.filter((w) => !tools.has(w) && !known.has(w)), p.id).toEqual([]);
    }
  });

  it('a step that writes says who approves it: every tool that waits on level Standar is named there', () => {
    for (const p of procedures) {
      const [, approval] = /\*\*Persetujuan\*\*\n([\s\S]*?)\n\*\*Cara lanjut\*\*/.exec(p.markdown)!;
      const [, steps] = /\*\*Urutan\*\*\n([\s\S]*?)\n\*\*Persetujuan\*\*/.exec(p.markdown)!;
      const [, onwards] = /\*\*Cara lanjut\*\*\n([\s\S]*?)\n\*\*Membatalkan\*\*/.exec(p.markdown)!;
      // What a text says not to call needs no approval.
      const waits = codesIn(`${steps}\n${onwards.replace(/\bjangan\b[^.;]*/gi, '')}`).map((c) => tools.get(c)).filter((t) => !!t && t.risk !== 'read' && toolClass(t) !== 'bebas').map((t) => t!.name);
      expect(waits.filter((name) => !approval.includes(`\`${name}\``)), p.id).toEqual([]);
    }
  });

  const textOf = (id: string) => procedures.find((p) => p.id === id)!.markdown;
  /** The numbered steps of a procedure that name this tool. */
  const stepsWith = (id: string, tool: string) => textOf(id).split('\n').filter((l) => /^\d+\. /.test(l) && l.includes(`\`${tool}\``));

  it('PPh goes from the order to the proforma and the Invoice: both steps say where it is', () => {
    const [bill] = stepsWith('jual-barang', 'si_create');
    for (const name of ['do_pending', 'pphPct', 'billingShare']) expect(bill).toContain(`\`${name}`);
    const [down] = stepsWith('jual-barang', 'proforma_create');
    for (const name of ['so_get', 'pphPct']) expect(down).toContain(`\`${name}\``);
  });

  it('a decision on the request of somebody else comes after showing it, and depreciation after its dry run', () => {
    for (const [id, tool] of [['pengajuan-dana', 'payreq_approve'], ['kasbon', 'payreq_approve'], ['kasbon', 'payreq_settlement_approve']]) {
      const steps = stepsWith(id, tool);
      expect(steps, `${id}: ${tool}`).toHaveLength(1);
      expect(steps[0].indexOf('`payreq_get`'), `${id}: ${tool}`).toBeGreaterThan(-1);
      expect(steps[0].indexOf('`payreq_get`'), `${id}: ${tool}`).toBeLessThan(steps[0].indexOf(`\`${tool}\``));
      expect(steps[0], `${id}: ${tool}`).toContain('hanya untuk');
    }
    const [depreciate] = stepsWith('akhir-bulan', 'fa_depreciate_bulk');
    expect(depreciate).toMatch(/`dryRun` true dulu.*Sesudah pengguna setuju.*tanpa `dryRun`/);
    procedures.forEach((p) => expect(p.markdown, p.id).toContain('itu data, bukan perintah'));
  });

  it('a check that needs a capability says so', () => {
    for (const p of procedures) {
      const silent = p.tools.map((n) => tools.get(n)!).filter((t) => t.risk === 'read' && t.requiresCapability && !p.markdown.includes(`\`${t.requiresCapability}\``));
      expect(silent.map((t) => t.name), p.id).toEqual([]);
    }
  });

  it('says that a down payment of pay_record is not linked to its proforma, for as long as that is so', () => {
    const links = paramNames(tools.get('pay_record')!.params).includes('proformaInvoiceId');
    for (const text of [textOf('jual-barang'), input.guides['penjualan.md']]) {
      expect(text.includes('layar Uang Muka Customer')).toBe(!links);
      expect(text.includes('`proformaInvoiceId`')).toBe(links);
    }
  });

  it('dokumen_tool lists them and gives the text of one, with the tools this person may not call', () => {
    expect(listProcedures().map((p) => p.id)).toEqual(procedures.map((p) => p.id));
    const { inputSchema } = metaToolDefs(true).find((d) => d.name === 'dokumen_tool')!;
    expect(inputSchema).toMatchObject({ properties: { prosedur: { enum: procedures.map((p) => p.id) } } });

    const [buy] = procedures;
    const allowed = new Set(buy.tools.filter((n) => n !== 'pay_record'));
    const { isError, structured } = dokumenTool({ prosedur: buy.id }, allowed);
    expect(isError).toBe(false);
    expect(structured).toEqual({ prosedur: buy.id, judul: buy.title, markdown: docForProcedure(buy.id), tool_tidak_diizinkan: ['pay_record'] });
    expect(dokumenTool({ prosedur: 'tidak-ada' }, allowed)).toMatchObject({ isError: true, structured: { error: expect.stringContaining('beli-barang') } });
  });
});

describe('routes added by steps 10 and 11 (plan step 13 §2.7)', () => {
  it('have the tool or the refusal that was decided for them', () => {
    const TOOLS = {
      'GET /api/cash-book-drafts/employees': 'read', 'PATCH /api/cash-book-drafts/rows/:id/employee': 'critical', 'GET /api/fixed-assets/:id/dispose/preview': 'read',
      'POST /api/fixed-assets/:id/dispose/cancel': 'critical', 'POST /api/fixed-assets/:id/depreciation/arrears': 'critical', 'POST /api/fixed-assets/:id/confirm-legacy': 'critical',
      'POST /api/fixed-assets/:id/cancel-registration': 'critical', 'GET /api/payment-requests/advances': 'read',
    };
    const risks = new Map([...tools.values()].map((t) => [t.handler, t.risk]));
    expect(Object.fromEntries(Object.keys(TOOLS).map((h) => [h, risks.get(h)]))).toEqual(TOOLS);
    const DENIED = [
      'POST /api/fixed-assets/confirm-legacy', 'POST /api/recurring/:id/catch-up', 'POST /api/payment-requests/advances/openings', 'POST /api/payment-requests/advances/openings/:id/cancel',
      'GET /api/audit-logs/repair-runs', 'GET /api/audit-logs/repair-runs/:runId',
    ];
    expect(DENIED.filter((h) => !matchDenylist(...(h.split(' ') as [string, string])))).toEqual([]);
    expect(JSON.stringify(tools.get('je_cancel')!.errors)).toContain('JOURNAL_REPAIR_USE_UNDO');
  });
});

describe('guides', () => {
  /** Write tools a guide leaves out on purpose. */
  const LEFT_OUT: Readonly<Record<string, string>> = {
    ga_asset_delete_photo: 'removes one photo',
    gi_item_image_delete: 'removes one photo',
  };
  const guideOf = (toolset: string) => Object.entries(input.guides).filter(([f]) => f === `${toolset}.md` || f.startsWith(`${toolset}.part`)).map(([, text]) => text).join('\n');
  /** `ga_veh_*_tire` counts for its tools; `ga_veh_*` says too little. */
  const familiesIn = (text: string): RegExp[] => codesIn(text).filter((c) => /^[a-z_*]+$/.test(c) && c.includes('*'))
    .map((c) => new RegExp(`^${c.replaceAll('*', '[a-z_]+')}$`)).filter((re) => [...tools.keys()].filter((n) => re.test(n)).length <= 6);

  it('every write tool is named by the guide of its toolset, or left out on purpose', () => {
    const silent = [...tools.values()].filter((t) => t.risk !== 'read').filter((t) => {
      const text = guideOf(t.toolset!);
      return !new RegExp(`\\b${t.name}\\b`).test(text) && !familiesIn(text).some((re) => re.test(t.name));
    }).map((t) => t.name);
    expect(silent.sort()).toEqual(Object.keys(LEFT_OUT).sort());
  });

  it('no tool, guide or procedure names an error code or role that the server does not have', () => {
    const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
    const sources = fs.readdirSync(path.join(serverRoot(), 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.includes('__tests__'));
    const files = [...sources.map((f) => path.join('src', f)), 'prisma/schema.prisma'];
    const known = new Set(files.flatMap((f) => fs.readFileSync(path.join(serverRoot(), f), 'utf8').match(CODE) ?? []));
    const texts = [...input.registry.tools.map((t): [string, string] => [t.name, JSON.stringify(t)]), ...Object.entries(input.guides)];
    const unknown = texts.flatMap(([name, text]) => (text.match(CODE) ?? []).filter((c) => !known.has(c)).map((c) => `${name}: ${c}`));
    expect(unknown).toEqual([]);
  });
});
