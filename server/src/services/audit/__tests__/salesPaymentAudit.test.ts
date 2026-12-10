import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  SALES_PAYMENT_AUDIT_SECTIONS, SALES_PAYMENT_AUDIT_SECTION_IDS, parseSalesPaymentAuditArgs, runSalesPaymentAudit, salesPaymentAuditCsv,
} from '../salesPaymentAudit';
import {
  deliveryBillingSql, purchaseInvoiceStatusSql, returnCreditSql, salesAccountsSql, salesTotalsSql, soLinksSql,
} from '../salesPaymentAuditSql';
import type { Tx } from '../salesPaymentAuditTypes';

const sqlOf = (q: Prisma.Sql) => q.sql.replace(/\s+/g, ' ');
const off = { softCancel: false };
const on = { softCancel: true };

describe('parseSalesPaymentAuditArgs', () => {
  it('reads --out and repeatable --section, keeping each section once', () => {
    expect(parseSalesPaymentAuditArgs(['--out', 'a.csv', '--section', 'sales-totals', '--section', 'so-links', '--section', 'sales-totals']))
      .toEqual({ out: 'a.csv', sections: ['sales-totals', 'so-links'] });
    expect(parseSalesPaymentAuditArgs([])).toEqual({ out: null, sections: [] });
  });

  it('refuses an unknown section, a flag without a value and any other argument (no --apply)', () => {
    expect(() => parseSalesPaymentAuditArgs(['--section', 'nope'])).toThrow(/Unknown section nope \(known: delivery-billing, /);
    expect(() => parseSalesPaymentAuditArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseSalesPaymentAuditArgs(['--section', '--out', 'x'])).toThrow('--section needs a value');
    expect(() => parseSalesPaymentAuditArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });
});

describe('section registry', () => {
  it('has the six sales sections, in plan order', () => {
    expect(SALES_PAYMENT_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...SALES_PAYMENT_AUDIT_SECTION_IDS]);
    expect(SALES_PAYMENT_AUDIT_SECTION_IDS).toEqual([
      'delivery-billing', 'return-credit', 'sales-accounts', 'sales-totals', 'invoice-status', 'so-links',
    ]);
  });
});

describe('query builders', () => {
  it('every query is a plain SELECT (WITH or SELECT), never a write or a lock', () => {
    const all = [
      deliveryBillingSql(), returnCreditSql(off), returnCreditSql(on), salesAccountsSql(), salesTotalsSql(), soLinksSql(), purchaseInvoiceStatusSql(),
    ];
    for (const q of all) {
      const text = sqlOf(q).trim();
      expect(text).toMatch(/^(WITH|SELECT)\b/);
      expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b|FOR UPDATE/i);
    }
  });

  it('delivery-billing names its four kinds and finds from-invoice notes by their SalesInvoice stock-out', () => {
    const text = sqlOf(deliveryBillingSql());
    for (const cause of ['invoiced-line-unbilled', 'qty-differs', 'item-differs', 'customer-differs', 'invoice-before-note', 'from-invoice-note-released', 'pending-line-no-item']) {
      expect(text).toContain(cause);
    }
    expect(text).toContain("sm.reference_type = 'SalesInvoice'");
    expect(text).toContain('dn.invoice_id IS NULL');
  });

  it('soft-cancelled allocations are left out only once the column exists', () => {
    expect(sqlOf(returnCreditSql(off))).not.toContain('pa.is_cancelled');
    expect(sqlOf(returnCreditSql(on))).toContain('NOT pa.is_cancelled');
  });

  it('sales-totals recomputes Sales Order, quotation and proforma totals with PPN before the header discount', () => {
    const text = sqlOf(salesTotalsSql());
    expect(text).toContain('(t.sub + t.tax - t.pph - d.potongan + d.biaya_lain)');
    expect(text).toContain('SUM(ROUND(l.quantity * l.rate * (1 - l.discount / 100), 2)) * MAX(h.tax_pct) / 100');
    expect(text).toContain("d.grand_total < 0 AND d.status::text <> 'Cancelled'");
  });

});

describe('runSalesPaymentAudit', () => {
  it('reports a section whose columns are missing as not available and does not run it', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'delivery_order_items.sales_order_item_id' }]);
    const results = await runSalesPaymentAudit({ $queryRaw: queryRaw } as unknown as Tx, { only: ['so-links'] });
    expect(results).toEqual([{
      id: 'so-links', title: SALES_PAYMENT_AUDIT_SECTIONS.at(-1)!.title, unavailable: ['delivery_orders.sales_order_id'], rows: [],
    }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('probes the optional columns too, adapts the query to them and dates rows by business day', async () => {
    const queryRaw = vi.fn()
      .mockResolvedValueOnce([
        { name: 'sales_returns.credit_created_amount' }, { name: 'sales_returns.customer_deposit_id' }, { name: 'customer_deposit_applications.is_cancelled' },
      ])
      .mockResolvedValueOnce([{
        key: 'si-1', document: 'SI-1', date: new Date('2301-03-01T17:30:00.000Z'), party: 'C', amount: '5.00', cause: 'credit-above-received', detail: 'd',
      }]);
    const results = await runSalesPaymentAudit({ $queryRaw: queryRaw } as unknown as Tx, { only: ['return-credit'] });
    const [strings, ...values] = queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    expect(Prisma.sql(strings, ...values).values).toEqual(expect.arrayContaining(['payment_allocations', 'is_cancelled']));
    expect(sqlOf(queryRaw.mock.calls[1]![0] as Prisma.Sql)).not.toContain('pa.is_cancelled');
    expect(results[0]!.unavailable).toBeNull();
    expect(results[0]!.rows).toEqual([expect.objectContaining({ section: 'return-credit', key: 'si-1', date: '2301-03-02' })]);
  });
});

describe('salesPaymentAuditCsv', () => {
  it('writes one header, the rows, and one not-available row per missing section', () => {
    const csv = salesPaymentAuditCsv([
      { id: 'sales-totals', title: 't', unavailable: null, rows: [{
        section: 'sales-totals', cause: 'negative-total', key: 'k', document: 'SI-1', date: '2301-03-02', party: 'CV "A"', amount: '-5.00', detail: 'a, b',
      }] },
      { id: 'so-links', title: 't', unavailable: ['delivery_orders.sales_order_id'], rows: [] },
    ]);
    expect(csv.split('\n')).toEqual([
      'section,cause,key,document,date,party,amount,detail',
      `sales-totals,negative-total,k,SI-1,2301-03-02,"CV ""A""",'-5.00,"a, b"`,
      'so-links,not-available,,,,,,missing columns: delivery_orders.sales_order_id',
      '',
    ]);
  });
});
