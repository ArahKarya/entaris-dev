import { describe, expect, it, vi } from 'vitest';
import {
  LEGACY_INVENTORY_AUDIT_SECTIONS, legacyInventoryAuditCsv, parseLegacyInventoryAuditArgs, runLegacyInventoryAudit,
} from '../legacyInventoryAudit';
import { LEGACY_INVENTORY_AUDIT_SECTION_IDS, finding, type Tx } from '../legacyInventoryAuditTypes';

const txOf = (queryRaw: ReturnType<typeof vi.fn>, executeRaw = vi.fn()) => ({ $queryRaw: queryRaw, $executeRaw: executeRaw }) as unknown as Tx;

describe('parseLegacyInventoryAuditArgs', () => {
  it('reads --out and repeatable --section, keeping each section once', () => {
    expect(parseLegacyInventoryAuditArgs(['--out', 'a.csv', '--section', 'do-partial-billed', '--section', 'do-partial-billed']))
      .toEqual({ out: 'a.csv', sections: ['do-partial-billed'] });
    expect(parseLegacyInventoryAuditArgs([])).toEqual({ out: null, sections: [] });
  });

  it('refuses an unknown section, a flag without a value and any other argument (no --apply)', () => {
    expect(() => parseLegacyInventoryAuditArgs(['--section', 'assets'])).toThrow(/Unknown section assets \(known: opening-stock-dupes, /);
    expect(() => parseLegacyInventoryAuditArgs(['--out', '--section'])).toThrow('--out needs a value');
    expect(() => parseLegacyInventoryAuditArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });
});

describe('runLegacyInventoryAudit', () => {
  it('has the five plan sections, in plan order', () => {
    expect(LEGACY_INVENTORY_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...LEGACY_INVENTORY_AUDIT_SECTION_IDS]);
    expect(LEGACY_INVENTORY_AUDIT_SECTION_IDS).toEqual([
      'opening-stock-dupes', 'opname-revaluation', 'sjs-linked-short', 'do-partial-billed', 'inventory-components',
    ]);
  });

  it('names the columns an older database lacks and reports a failing section with its message', async () => {
    const lacking = await runLegacyInventoryAudit(txOf(vi.fn().mockResolvedValue([])), { only: ['sjs-linked-short'] });
    expect(lacking[0]).toMatchObject({ unavailable: ['temporary_delivery_notes.delivery_order_id', 'temporary_delivery_note_items.quantity'], rows: [] });

    const present = ['temporary_delivery_notes.delivery_order_id', 'temporary_delivery_note_items.quantity'].map((name) => ({ name }));
    const executeRaw = vi.fn();
    const failing = await runLegacyInventoryAudit(
      txOf(vi.fn().mockResolvedValueOnce(present).mockRejectedValueOnce(new Error('no such\n column')), executeRaw), { only: ['sjs-linked-short'] });
    expect(failing[0]).toMatchObject({ unavailable: null, failed: 'no such column', rows: [] });
    expect(executeRaw.mock.calls.map(([q]) => q[0])).toEqual(['SAVEPOINT legacy_inventory_audit', 'ROLLBACK TO SAVEPOINT legacy_inventory_audit']);
  });
});

describe('legacyInventoryAuditCsv', () => {
  it('keeps numbers as numbers, guards formulas and says why a section is empty', () => {
    const base = { title: '', unavailable: null, failed: null, rows: [] };
    const csv = legacyInventoryAuditCsv([
      { ...base, id: 'do-partial-billed', rows: [{ section: 'do-partial-billed', ...finding({
        cause: 'line-unbilled', key: 'k', document: 'SJ-1', detail: '=1+1', fiscalYear: '2520', yearClosed: true, quantity: '-5.000', amount: '-10.00',
      }) }] },
      { ...base, id: 'sjs-linked-short', unavailable: ['a.b'] },
      { ...base, id: 'opname-revaluation', failed: 'boom, again' },
    ]);
    expect(csv.split('\n')).toEqual([
      'section,cause,key,document,date,fiscalYear,yearClosed,account,item,party,quantity,amount,detail',
      "do-partial-billed,line-unbilled,k,SJ-1,,2520,true,,,,-5.000,-10.00,'=1+1",
      'sjs-linked-short,not-available,,,,,,,,,,,missing columns: a.b',
      'opname-revaluation,failed,,,,,,,,,,,"boom, again"',
      '',
    ]);
  });
});
