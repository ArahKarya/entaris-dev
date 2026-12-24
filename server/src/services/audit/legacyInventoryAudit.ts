// Core of scripts/repair/e11-legacy-inventory-audit.ts: the read-only audit of old inventory data and
// delivery notes the accountant reviews before any repair of step 11 runs (plan step 11, PR-11.0b, §8).
// Nothing is written and nothing is repaired. Sections:
//   opening-stock-dupes   items with more than one active opening balance movement (E3-R18)
//   opname-revaluation    old stock counts whose journal revalued stock without a movement (E3-R12)
//   sjs-linked-short      temporary notes linked to a Surat Jalan that delivers less (E3-R20)
//   do-partial-billed     lines of a billed Surat Jalan never billed, with their stock value (#10)
//   inventory-components  ledger against value book per account, today and at the valuation baseline,
//                         and what the gap is made of, per year of origin (#6, #11)
// Assets, guarantees and employee advances are in the registers audit (registersAudit.ts, #21, #22).
// A section reading a column an older database lacks reports "not available"; each section runs under a
// savepoint, so one that fails is reported with the database's message and the next ones run.

import { csvCell } from '../../utils/csv';
import { missingColumns } from '../purchasing/purchaseAudit';
import type { ColumnRef } from '../purchasing/purchaseAuditTypes';
import { openingStockDupes, opnameRevaluation, partiallyBilledDeliveries, sjsLinkedShort } from './legacyInventoryAuditDocs';
import { inventoryComponents } from './legacyInventoryComponents';
import {
  LEGACY_INVENTORY_AUDIT_CSV_COLUMNS, LEGACY_INVENTORY_AUDIT_SECTION_IDS, finding,
  type LegacyInventoryAuditSectionId, type LegacyInventoryRow, type LegacyInventorySection, type LegacyInventorySectionResult, type Tx,
} from './legacyInventoryAuditTypes';

const refName = (r: ColumnRef) => `${r.table}.${r.column}`;
const cols = (table: string, ...columns: string[]): ColumnRef[] => columns.map((column) => ({ table, column }));
const VALUE_LEDGER = cols('stock_movements', 'value_delta', 'adjusts_movement_id');

export const LEGACY_INVENTORY_AUDIT_SECTIONS: readonly LegacyInventorySection[] = [
  { id: 'opening-stock-dupes', title: 'Items with more than one active opening balance', requires: VALUE_LEDGER, run: openingStockDupes },
  { id: 'opname-revaluation', title: 'Old stock counts that revalued stock in their journal only', requires: VALUE_LEDGER, run: opnameRevaluation },
  { id: 'sjs-linked-short', title: 'Temporary notes linked to a Surat Jalan that delivers less than they sent',
    requires: [...cols('temporary_delivery_notes', 'delivery_order_id'), ...cols('temporary_delivery_note_items', 'quantity')], run: sjsLinkedShort },
  { id: 'do-partial-billed', title: 'Lines of a billed Surat Jalan that were never billed (open question #10)',
    requires: [...VALUE_LEDGER, ...cols('sales_invoice_items', 'delivery_order_item_id')], run: partiallyBilledDeliveries },
  { id: 'inventory-components', title: 'Inventory in the ledger against the value book, today and at the baseline, by component (open questions #6, #11)',
    requires: [
      ...VALUE_LEDGER, ...cols('inventory_items', 'stock_value'), ...cols('journal_entries', 'source_key'),
      ...cols('goods_receipt_items', 'locked_unit_cost', 'stock_movement_id'), ...cols('purchase_invoice_items', 'goods_receipt_item_id'),
    ],
    run: inventoryComponents },
];

/** Runs the chosen sections (all when `only` is empty) in registry order over the caller's transaction. */
export async function runLegacyInventoryAudit(
  tx: Tx, opts: { only?: readonly LegacyInventoryAuditSectionId[] } = {},
): Promise<LegacyInventorySectionResult[]> {
  const only = opts.only ?? [];
  const chosen = LEGACY_INVENTORY_AUDIT_SECTIONS.filter((s) => only.length === 0 || only.includes(s.id));
  const refs = new Map(chosen.flatMap((s) => s.requires).map((r) => [refName(r), r]));
  const missing = new Set(await missingColumns(tx, [...refs.values()]));
  const results: LegacyInventorySectionResult[] = [];
  for (const s of chosen) {
    const lacking = s.requires.map(refName).filter((n) => missing.has(n));
    results.push(lacking.length > 0
      ? { id: s.id, title: s.title, unavailable: lacking, failed: null, rows: [] }
      : { id: s.id, title: s.title, unavailable: null, ...(await runGuarded(tx, s)) });
  }
  return results;
}

/** Runs one section under a savepoint, so an error it hits leaves the snapshot usable for the next one. */
async function runGuarded(tx: Tx, s: LegacyInventorySection): Promise<Pick<LegacyInventorySectionResult, 'failed' | 'rows'>> {
  await tx.$executeRaw`SAVEPOINT legacy_inventory_audit`;
  try {
    const rows = (await s.run(tx)).map((r) => ({ section: s.id, ...r }));
    await tx.$executeRaw`RELEASE SAVEPOINT legacy_inventory_audit`;
    return { failed: null, rows };
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT legacy_inventory_audit`;
    return { failed: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim(), rows: [] };
  }
}

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** A plain number in `amount` or `quantity` stays a number (a negative one too); everything else keeps the formula guard. */
function cellOf(r: LegacyInventoryRow, c: (typeof LEGACY_INVENTORY_AUDIT_CSV_COLUMNS)[number]): string {
  const value = r[c];
  return (c === 'amount' || c === 'quantity') && typeof value === 'string' && PLAIN_NUMBER.test(value) ? value : csvCell(value);
}

/** One CSV for the accountant; a section that is not available or failed gets one row saying so. */
export function legacyInventoryAuditCsv(results: readonly LegacyInventorySectionResult[]): string {
  const lines = results.flatMap((s) => {
    const status = (cause: string, detail: string): LegacyInventoryRow[] => [{ section: s.id, ...finding({ cause, key: '', document: '', detail }) }];
    const rows = s.unavailable ? status('not-available', `missing columns: ${s.unavailable.join(', ')}`)
      : s.failed !== null ? status('failed', s.failed) : s.rows;
    return rows.map((r) => LEGACY_INVENTORY_AUDIT_CSV_COLUMNS.map((c) => cellOf(r, c)).join(','));
  });
  return `${[LEGACY_INVENTORY_AUDIT_CSV_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

export interface LegacyInventoryAuditCliOptions {
  out: string | null;
  sections: LegacyInventoryAuditSectionId[];
}

const isSectionId = (v: string): v is LegacyInventoryAuditSectionId => (LEGACY_INVENTORY_AUDIT_SECTION_IDS as readonly string[]).includes(v);

/** Command line of the audit: read-only, so no --apply. */
export function parseLegacyInventoryAuditArgs(argv: readonly string[]): LegacyInventoryAuditCliOptions {
  const opts: LegacyInventoryAuditCliOptions = { out: null, sections: [] };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = value(i++, a);
    else if (a === '--section') {
      const id = value(i++, a);
      if (!isSectionId(id)) throw new Error(`Unknown section ${id} (known: ${LEGACY_INVENTORY_AUDIT_SECTION_IDS.join(', ')})`);
      if (!opts.sections.includes(id)) opts.sections = [...opts.sections, id];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}
