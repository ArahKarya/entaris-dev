// What the guides and tool texts say about rights, approvals and numbers, held against the code (plan
// step 13 PR-13.D1): an agent acts on these sentences, so one that fell behind misleads it.
import { describe, expect, it } from 'vitest';
import { generateDocs, loadGeneratorInput } from '../catalog/docsGenerator';
import { S12_PENDING_TYPES } from '../catalog/generatedFacts';
import { BUILTIN_ROLES, CAPABILITY_KEYS, DEFAULT_CAPS, MODULE_KEYS } from '../../constants/modules';
import { AIRA_SWITCHES } from '../../services/airaSwitches';
import { HPP_RULE_TYPE } from '../../services/approvalAuthority';
import { GATED_DOCUMENT_TYPES } from '../../services/approvalGate';
import { resubmitAmount } from '../../services/approvalResubmit';
import { APPROVAL_RULE_DOCUMENT_TYPES } from '../../utils/approvalRuleSchemas';
import { isMetaTool } from '../../mcp/meta';

const input = loadGeneratorInput();
const docs = generateDocs(input);
const tools = input.registry.tools;
const toolNames = new Set(tools.map((t) => t.name));

/** Cells of the table rows whose first cell is one of `keys`, in document order. */
function rowsOf(markdown: string, keys: readonly string[]): string[][] {
  return markdown.split('\n').filter((l) => l.startsWith('| `'))
    .map((l) => l.split('|').slice(1, -1).map((c) => c.trim()))
    .filter(([first]) => keys.includes(first.replaceAll('`', '')));
}

const roles = (cap: string): string[] => BUILTIN_ROLES.filter((r) => r.isSuperAdmin || DEFAULT_CAPS[r.key]?.includes(cap)).map((r) => r.key);

/** Every text an agent or integrator reads: generated pages, the hand-written ones, and all registry strings. */
const texts: Record<string, string> = {
  ...Object.fromEntries(Object.entries(docs).filter(([name]) => name.endsWith('.md'))),
  'aira-tool-router.json': tools.map((t) => JSON.stringify(t)).join('\n'),
};

describe('approval types', () => {
  const pending = (type: string): boolean => ([...S12_PENDING_TYPES, HPP_RULE_TYPE] as readonly string[]).includes(type);
  const rows = rowsOf(docs['persetujuan.md'], APPROVAL_RULE_DOCUMENT_TYPES);

  it('the guide lists exactly GATED_DOCUMENT_TYPES and PurchaseOrder, without the types lane L14 still has to describe', () => {
    expect(rows.map(([type]) => type.replaceAll('`', '')).sort()).toEqual([...GATED_DOCUMENT_TYPES, 'PurchaseOrder'].filter((t) => !pending(t)).sort());
  });

  it('names real tools, and says "bisa" for exactly the types a requester can resubmit', async () => {
    for (const [type, , from, , resubmit] of rows) {
      const named = [...from.matchAll(/`([a-z]+_[a-z_]+)`/g)].map((m) => m[1]);
      expect(named.length, type).toBeGreaterThan(0);
      expect(named.filter((n) => !toolNames.has(n)), type).toEqual([]);
      const known = (await resubmitAmount({} as never, type.replaceAll('`', ''), {})) !== null;
      expect(resubmit, type).toBe(known ? 'bisa' : 'tidak');
    }
  });

  it('the rule tool offers every type a rule can have', () => {
    const param = tools.find((t) => t.name === 'appr_rule_create')!.params!.find((p) => p.name === 'documentType')!;
    expect(APPROVAL_RULE_DOCUMENT_TYPES.filter((t) => !pending(t) && !param.description?.includes(t))).toEqual([]);
  });
});

describe('what waits for approval at which level', () => {
  const ALSO_DIRECT = 'Persetujuan dokumen, juga di level Langsung';
  const pages = new Map((JSON.parse(docs['catalog.json']).tools as { name: string; doc: string }[]).map((t) => [t.name, t.doc]));
  const gated = [...pages].filter(([, doc]) => doc.includes(ALSO_DIRECT)).map(([name]) => name).sort();

  it('a tool whose route can ask for a document approval says so, also for level Langsung', () => {
    expect(gated).toEqual([
      'do_create', 'pi_create', 'pi_revise_price', 'po_create', 'po_submit', 'pret_create', 'prod_draft_post', 'prod_run_update', 'sret_create', 'si_close_remainder',
    ].sort());
    for (const name of gated) expect(pages.get(name), name).toMatch(/\*\*Risk:\*\*.*kecuali persetujuan dokumennya/);
    const inTable = rowsOf(docs['persetujuan.md'], APPROVAL_RULE_DOCUMENT_TYPES).flatMap(([, , from]) => [...from.matchAll(/`([a-z]+_[a-z_]+)`/g)].map((m) => m[1]));
    expect(gated.filter((name) => !inTable.includes(name))).toEqual([]);
  });

  it('every tool whose own description announces a 202 has that line', () => {
    const announced = tools.filter((t) => /\b202\b/.test(t.desc)).map((t) => t.name);
    expect(announced.length).toBeGreaterThan(5); // the pattern still finds them
    expect(announced.filter((name) => !gated.includes(name))).toEqual([]);
  });

  it('no text says that a tool always waits, without naming the level', () => {
    const always = /wajib-approve|wajib konfirmasi|konfirmasi manusia|wajib persetujuan|draft\/approve|\(dengan persetujuan\)|butuh konfirmasi/i;
    expect(Object.entries(texts).flatMap(([name, text]) => text.split('\n').filter((l) => always.test(l)).map((l) => `${name}: ${l.slice(0, 120)}`))).toEqual([]);
  });
});

describe('who holds a right', () => {
  it('the guide lists every capability with its default holders', () => {
    const rows = rowsOf(docs['persetujuan.md'], CAPABILITY_KEYS).map(([cap, , holders]) => [cap.replaceAll('`', ''), holders]);
    expect(rows).toEqual(CAPABILITY_KEYS.map((cap) => [cap, roles(cap).join(', ')]));
  });

  it('no other sentence names other default holders', () => {
    const claim = new RegExp(`(${CAPABILITY_KEYS.map((k) => k.replace('.', '\\.')).join('|')})\`? \\((?:default|bawaan):? ([^)]+)\\)`, 'g');
    const wrong: string[] = [];
    let seen = 0;
    for (const [name, text] of Object.entries(texts)) {
      for (const [sentence, cap, holders] of text.matchAll(claim)) {
        seen += 1;
        const named = BUILTIN_ROLES.filter((r) => holders.includes(r.key) || (r.key === 'Accountant' && holders.includes('Akuntan'))).map((r) => r.key);
        if (named.join() !== roles(cap).join()) wrong.push(`${name}: ${sentence}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(seen).toBeGreaterThan(20); // the pattern still finds them
  });
});

describe('numbers and generated parts', () => {
  it('the hand-written pages carry the current number of tools', () => {
    for (const page of ['ARSITEKTUR-MCP.md', 'PANDUAN-KLIEN-MCP.md']) {
      const numbers = [...docs[page].matchAll(/(\d+)(?:<!--\/-->)?(?:\*\*)? (?:tool|definisi)\b/g)].map((m) => Number(m[1])).filter((n) => n > 100);
      expect(numbers.length, page).toBeGreaterThan(0);
      expect(new Set(numbers), page).toEqual(new Set([tools.length]));
    }
  });

  it('no placeholder is left, and an unknown one stops the generator', () => {
    expect(Object.entries(docs).filter(([, text]) => /\{\{[A-Z_]+\}\}/.test(text)).map(([name]) => name)).toEqual([]);
    expect(() => generateDocs({ ...input, guides: { ...input.guides, 'sistem.md': 'x {{SALAH_KETIK}}' } })).toThrow('SALAH_KETIK');
  });

  it('every tool a guide names exists', () => {
    // Modules, a table, notification and reference types, and former names a guide explains.
    const notTools = new Set([...MODULE_KEYS, 'audit_trail', 'ga_finance', 'gd_expiring', 'po_overdue', 'prod_run_create']);
    const prefixes = new Set([...toolNames].map((n) => n.split('_')[0]));
    const missing = Object.entries(input.guides).flatMap(([file, text]) =>
      [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1])
        .filter((n) => prefixes.has(n.split('_')[0]) && !toolNames.has(n) && !isMetaTool(n) && !notTools.has(n)).map((n) => `${file}: ${n}`));
    expect(missing).toEqual([]);
  });
});

describe('what an agent has to know to work safely', () => {
  it('the sistem guide explains the retry answers, clearing, Perlu Cek, the daily summary and every guard option', () => {
    const guide = docs['sistem.md'];
    const words = ['idempotencyKey', 'needs_check', 'sudahDicek', 'kosongkan', 'argumen_diabaikan', 'NeedsCheck', '17.00 WIB'];
    expect(words.filter((w) => !guide.includes(w))).toEqual([]);
    const options = Object.entries(AIRA_SWITCHES).filter(([, s]) => s.kind === 'pengaman');
    expect(options.filter(([key, s]) => !guide.includes(`| \`${key}\` | ${s.name} |`)).map(([key]) => key)).toEqual([]);
  });

  it('after needs_check an agent waits and repeats with the same key before it may use sudahDicek', () => {
    const passages = [
      docs['sistem.md'].match(/\*\*`needs_check: true`\*\*[\s\S]*?(?=\n- \*\*Perlu Cek)/)?.[0],
      docs['PANDUAN-KLIEN-MCP.md'].split('\n').find((l) => l.startsWith('| Hasil `needs_check: true`')),
    ];
    for (const passage of passages) {
      const steps = ['masih berjalan', 'unggu beberapa menit', '`idempotencyKey` yang sama', '`periksa_dengan`', '`sudahDicek: true`', '`idempotencyKey` baru'];
      const at = steps.map((step) => passage?.indexOf(step) ?? -1);
      expect(at).not.toContain(-1);
      expect(at).toEqual([...at].sort((a, b) => a - b));
    }
  });

  it('no example shows an answer field the server never sends', () => {
    expect(Object.entries(docs).filter(([, text]) => /\\?"kind\\?": \\?"(read|action)/.test(text)).map(([name]) => name)).toEqual([]);
  });

  it('a read tool sends its filters in the query, each documented once', () => {
    const bad = tools.filter((t) => t.handler.startsWith('GET ')).filter((t) => {
      const names = (t.params ?? []).map((p) => p.name);
      return new Set(names).size !== names.length || t.params?.some((p) => p.in === 'body');
    });
    expect(bad.map((t) => t.name)).toEqual([]);
  });
});
