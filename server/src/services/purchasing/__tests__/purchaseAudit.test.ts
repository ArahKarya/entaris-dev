import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import {
  PURCHASE_AUDIT_SECTIONS, PURCHASE_AUDIT_SECTION_IDS, parsePurchaseAuditArgs, purchaseAuditCsv, runPurchaseAudit,
} from '../purchaseAudit';
import { payloadReceiptLineIds, queuedInvoiceFindings, type QueuedReceiptLine } from '../purchaseAuditQueue';
import {
  approvalQueueSql, legacyRevisionsSql, piServiceLinesSql, piSttMismatchSql, poDiscountSql, poOverReceivedSql, queuedReceiptLinesSql,
  returnLikeSql, sttBillingSql, sttPoMismatchSql,
} from '../purchaseAuditSql';
import type { Tx } from '../purchaseAuditTypes';

const sqlOf = (q: Prisma.Sql) => q.sql.replace(/\s+/g, ' ');

describe('parsePurchaseAuditArgs', () => {
  it('reads --out and repeatable --section, keeping each section once', () => {
    expect(parsePurchaseAuditArgs(['--out', 'a.csv', '--section', 'stt-billing', '--section', 'po-discount', '--section', 'stt-billing']))
      .toEqual({ out: 'a.csv', sections: ['stt-billing', 'po-discount'] });
    expect(parsePurchaseAuditArgs([])).toEqual({ out: null, sections: [] });
  });

  it('refuses an unknown section, a flag without a value and any other argument (no --apply)', () => {
    expect(() => parsePurchaseAuditArgs(['--section', 'nope'])).toThrow(/Unknown section nope \(known: po-over-received, /);
    expect(() => parsePurchaseAuditArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parsePurchaseAuditArgs(['--section', '--out', 'x'])).toThrow('--section needs a value');
    expect(() => parsePurchaseAuditArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });
});

describe('section registry', () => {
  it('has the plan sections in plan order, then the later ones', () => {
    expect(PURCHASE_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...PURCHASE_AUDIT_SECTION_IDS]);
    expect(PURCHASE_AUDIT_SECTION_IDS).toEqual([
      'po-over-received', 'stt-po-mismatch', 'pi-stt-mismatch', 'pi-service-lines', 'stt-billing', 'legacy-revisions', 'approval-queue', 'return-like', 'po-discount', 'input-vat',
    ]);
  });
});

describe('query builders', () => {
  it('every query is a plain SELECT (WITH or SELECT), never a write or a lock', () => {
    const all = [
      poOverReceivedSql(), sttPoMismatchSql(), piSttMismatchSql(2), piServiceLinesSql(), ...sttBillingSql(), legacyRevisionsSql(),
      ...returnLikeSql(), poDiscountSql(), approvalQueueSql(), queuedReceiptLinesSql(['a']),
    ];
    for (const q of all) {
      const text = sqlOf(q).trim();
      expect(text).toMatch(/^(WITH|SELECT)\b/);
      expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b|FOR UPDATE/i);
    }
  });

  it('po-over-received reports over-receipt and counter drift against active STTs only', () => {
    const text = sqlOf(poOverReceivedSql());
    expect(text).toContain('poi.qty_received > poi.quantity');
    expect(text).toContain('poi.qty_received <> COALESCE(stt.qty, 0)');
    expect(text).toContain("gr.status::text <> 'Cancelled'");
    expect(poOverReceivedSql().values).toEqual(expect.arrayContaining(['over-received', 'counter-drift']));
  });

  it('stt-po-mismatch compares item and unit and lists open PO lines without an item', () => {
    const text = sqlOf(sttPoMismatchSql());
    for (const cause of ['po-line-no-item', 'item-mismatch', 'unit-mismatch', 'open-po-line-no-item']) expect(text).toContain(cause);
    expect(text).toContain('lower(btrim(poi.unit)) <> lower(btrim(gri.unit))');
    expect(text).toContain('po.closed_at IS NULL');
  });

  it('pi-stt-mismatch binds the price tolerance and reads active invoices only, by effective qty', () => {
    const q = piSttMismatchSql(2);
    const text = sqlOf(q);
    expect(q.values).toContain(2);
    expect(q.values).toEqual(expect.arrayContaining(['item-mismatch', 'warehouse-mismatch', 'qty-over-receipt', 'price-over-po']));
    expect(text).toContain('po-over-billed');
    expect(text).toContain("pi.status::text <> 'Cancelled'");
    expect(text).toContain('CASE WHEN pii.timbangan_diterima > 0 THEN pii.timbangan_diterima ELSE pii.quantity END');
    expect(text).toContain('HAVING SUM(l.qty) > poi.quantity');
  });

  it('pi-service-lines takes lines without item and STT whose account is in the INVENTORY group', () => {
    const text = sqlOf(piServiceLinesSql());
    expect(text).toContain('WITH RECURSIVE');
    expect(text).toContain("m.role = 'INVENTORY'");
    expect(text).toContain('pii.inventory_item_id IS NULL AND pii.goods_receipt_item_id IS NULL');
    expect(text).toContain('pii.account_id IN (SELECT id FROM inv_tree)');
    expect(text).toContain("'PURCHASE_PRICE_VARIANCE'");
  });

  it('stt-billing has three queries: future Partial, billed twice, accrual ledger vs STTs', () => {
    const [partial, twice, accrual] = sttBillingSql().map(sqlOf);
    expect(partial).toContain('s.billed_lines > 0 AND s.billed_lines < s.lines');
    expect(partial).toContain('NOT gr.is_customer_owned');
    expect(twice).toContain('HAVING COUNT(*) > 1');
    expect(accrual).toContain("m.role = 'ACCRUED_PAYABLE'");
    expect(accrual).toContain('ROUND(gri.quantity * gri.locked_unit_cost, 2)');
    expect(accrual).toContain('FULL JOIN book');
  });

  it('legacy-revisions knows both narration formats', () => {
    const text = sqlOf(legacyRevisionsSql());
    expect(text).toContain("' (%'");
    expect(text).toContain("' —%'");
    expect(text).toContain('je.source_key IS NULL');
  });

  it('return-like reads manual rows only: movements without a document, MANUAL journals', () => {
    const [stock, journal] = returnLikeSql().map(sqlOf);
    expect(stock).toContain('m.reference_id IS NULL');
    expect(stock).toContain("m.movement_type::text IN ('Out', 'AdjustmentOut')");
    expect(journal).toContain("je.source_type::text = 'MANUAL'");
    expect(journal).toContain("~* 'retur'");
  });

  it('po-discount takes open lines with a discount and the qty still to receive', () => {
    const text = sqlOf(poDiscountSql());
    expect(text).toContain('poi.discount > 0 AND poi.qty_received < poi.quantity AND po.closed_at IS NULL');
  });
});

describe('queuedInvoiceFindings', () => {
  const receipt = (over: Partial<QueuedReceiptLine> = {}): QueuedReceiptLine => ({
    id: 'gri-1', inventoryItemId: 'item-a', warehouseId: 'wh-1', quantity: '1000.000', sttNumber: 'STT-1', status: 'Submitted', billed: false, ...over,
  });
  const map = (...lines: QueuedReceiptLine[]) => new Map(lines.map((l) => [l.id, l]));

  it('finds nothing on a payload that passes every hard rule', () => {
    const payload = { items: [
      { goodsReceiptItemId: 'gri-1', inventoryItemId: 'item-a', warehouseId: 'wh-1', quantity: 1000 },
      { itemName: 'Ongkos angkut', accountId: 'acc-1', quantity: 1 },
    ] };
    expect(queuedInvoiceFindings(payload, map(receipt()))).toEqual([]);
  });

  it('flags a service line without an account and an item line without an STT line', () => {
    const payload = { items: [{ itemName: 'Jasa', quantity: 1 }, { inventoryItemId: 'item-a', quantity: 5 }, { itemName: 'Jasa 2', quantity: 1 }] };
    expect(queuedInvoiceFindings(payload, map())).toEqual([
      { cause: 'service-line-no-account', lines: [1, 3] },
      { cause: 'item-line-without-receipt', lines: [2] },
    ]);
  });

  it('flags item or warehouse mismatch, qty above the STT line (received weight first) and a billed STT line', () => {
    const payload = { items: [
      { goodsReceiptItemId: 'gri-1', inventoryItemId: 'item-b', quantity: 900 },
      { goodsReceiptItemId: 'gri-2', warehouseId: 'wh-9', quantity: 10, timbanganDiterima: '1000.5' },
    ] };
    const out = queuedInvoiceFindings(payload, map(receipt(), receipt({ id: 'gri-2', billed: true })));
    expect(out).toEqual([
      { cause: 'receipt-item-mismatch', lines: [1, 2] },
      { cause: 'qty-over-receipt', lines: [2] },
      { cause: 'receipt-line-billed', lines: [2] },
    ]);
  });

  it('flags a missing or cancelled STT line, and survives junk payloads', () => {
    expect(queuedInvoiceFindings({ items: [{ goodsReceiptItemId: 'nope' }, { goodsReceiptItemId: 'gri-1' }] }, map(receipt({ status: 'Cancelled' }))))
      .toEqual([{ cause: 'receipt-line-missing', lines: [1, 2] }]);
    expect(queuedInvoiceFindings(null, map())).toEqual([]);
    expect(queuedInvoiceFindings({ items: 'x' }, map())).toEqual([]);
    expect(queuedInvoiceFindings({ items: [null, 3, { goodsReceiptItemId: 'gri-1', quantity: 'abc' }] }, map(receipt()))).toEqual([]);
    expect(payloadReceiptLineIds({ items: [{ goodsReceiptItemId: 'a' }, { goodsReceiptItemId: '' }, {}] })).toEqual(['a']);
  });
});

describe('runPurchaseAudit', () => {
  it('reports a section whose columns are missing as not available and does not run it', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'purchase_orders.closed_at' }]);
    const tx = { $queryRaw: queryRaw } as unknown as Tx;
    const results = await runPurchaseAudit(tx, { only: ['po-discount'] });
    expect(results).toEqual([{
      id: 'po-discount', title: 'Open PO lines with a discount', unavailable: ['purchase_orders.approval_status'], rows: [],
    }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('runs an available section and dates its rows by business day', async () => {
    const queryRaw = vi.fn()
      .mockResolvedValueOnce([{ name: 'purchase_orders.closed_at' }, { name: 'purchase_orders.approval_status' }])
      .mockResolvedValueOnce([{
        key: 'poi-1', document: 'PO-1', date: new Date('2211-03-01T17:30:00.000Z'), supplier: 'S', item: 'Gabah', quantity: '10.000',
        amount: '5.00', cause: 'open-discounted-line', detail: 'd',
      }]);
    const results = await runPurchaseAudit({ $queryRaw: queryRaw } as unknown as Tx, { only: ['po-discount'] });
    expect(results[0]!.unavailable).toBeNull();
    expect(results[0]!.rows).toEqual([expect.objectContaining({ section: 'po-discount', key: 'poi-1', date: '2211-03-02' })]);
  });
});

describe('purchaseAuditCsv', () => {
  it('writes one header, the rows, and one not-available row per missing section', () => {
    const csv = purchaseAuditCsv([
      { id: 'po-discount', title: 't', unavailable: null, rows: [{
        section: 'po-discount', cause: 'open-discounted-line', key: 'k', document: 'PO-1', date: '2211-03-02', supplier: 'CV "A"', item: null,
        quantity: '1.000', amount: '5.00', detail: 'a, b',
      }] },
      { id: 'legacy-revisions', title: 't', unavailable: ['journal_entries.source_key'], rows: [] },
    ]);
    expect(csv.split('\n')).toEqual([
      'section,cause,key,document,date,supplier,item,quantity,amount,detail',
      'po-discount,open-discounted-line,k,PO-1,2211-03-02,"CV ""A""",,1.000,5.00,"a, b"',
      'legacy-revisions,not-available,,,,,,,,missing columns: journal_entries.source_key',
      '',
    ]);
  });
});
