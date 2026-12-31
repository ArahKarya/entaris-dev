import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  SALES_PAYMENT_AUDIT_SECTIONS, SALES_PAYMENT_AUDIT_SECTION_IDS, parseSalesPaymentAuditArgs, runSalesPaymentAudit, salesPaymentAuditCsv,
} from '../salesPaymentAudit';
import {
  allocationHistorySql, depositsSql, overpaymentSql, paymentSplitsSql, refundUnsourcedSql, smallRemaindersSql,
} from '../salesPaymentAuditPaymentSql';
import {
  deliveryBillingSql, purchaseInvoiceStatusSql, returnCreditSql, salesAccountsSql, salesTotalsSql, soLinksSql,
} from '../salesPaymentAuditSql';
import type { Tx } from '../salesPaymentAuditTypes';

const sqlOf = (q: Prisma.Sql) => q.sql.replace(/\s+/g, ' ');
const off = { softCancel: false, sourceLink: false };
const on = { softCancel: true, sourceLink: true };

describe('parseSalesPaymentAuditArgs', () => {
  it('reads --out and repeatable --section, keeping each section once', () => {
    expect(parseSalesPaymentAuditArgs(['--out', 'a.csv', '--section', 'deposits', '--section', 'so-links', '--section', 'deposits']))
      .toEqual({ out: 'a.csv', sections: ['deposits', 'so-links'] });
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
  it('has the twelve plan sections, in plan order', () => {
    expect(SALES_PAYMENT_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...SALES_PAYMENT_AUDIT_SECTION_IDS]);
    expect(SALES_PAYMENT_AUDIT_SECTION_IDS).toEqual([
      'delivery-billing', 'return-credit', 'sales-accounts', 'sales-totals', 'payment-splits', 'allocation-history', 'overpayment',
      'refund-unsourced', 'deposits', 'small-remainders', 'invoice-status', 'so-links',
    ]);
  });
});

describe('query builders', () => {
  it('every query is a plain SELECT (WITH or SELECT), never a write or a lock', () => {
    const all = [
      deliveryBillingSql(), returnCreditSql(off), returnCreditSql({ ...on, invoiceIds: ['si-1'] }), salesAccountsSql(), salesTotalsSql({ orderPph: true }), salesTotalsSql({ orderPph: false }), soLinksSql(),
      paymentSplitsSql(), allocationHistorySql(), overpaymentSql(off), overpaymentSql(on), refundUnsourcedSql(off), refundUnsourcedSql({ ...on, partyIds: ['p-1'] }),
      depositsSql({ purchaseReturns: false, sourceLink: false }), depositsSql({ purchaseReturns: true, sourceLink: true }), smallRemaindersSql(10000), purchaseInvoiceStatusSql(),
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
    expect(sqlOf(overpaymentSql(off))).not.toContain('pa.is_cancelled');
    expect(sqlOf(overpaymentSql(on))).toContain('NOT pa.is_cancelled');
  });

  it('a party list narrows every row of overpayment and refund-unsourced, and nothing does without one', () => {
    const count = (q: Prisma.Sql) => sqlOf(q).split('party_id = ANY(').length - 1;
    expect([count(overpaymentSql(on)), count(refundUnsourcedSql(on))]).toEqual([0, 0]);
    expect([count(overpaymentSql({ ...on, partyIds: ['p-1'] })), count(refundUnsourcedSql({ ...on, partyIds: ['p-1'] }))]).toEqual([3, 2]);
  });

  it('the source payment link counts deposit credits and sourced refunds only once the column exists', () => {
    expect(sqlOf(overpaymentSql(off))).not.toContain('source_payment_id');
    expect(sqlOf(overpaymentSql(on))).toContain('c.source_payment_id = p.id');
    expect(sqlOf(refundUnsourcedSql(off))).not.toContain('source_payment_id');
    expect(sqlOf(refundUnsourcedSql(on))).toContain('f.source_payment_id IS NULL');
    expect(sqlOf(refundUnsourcedSql(on))).toContain('rf.source_payment_id IS NULL');
  });

  it('deposits reads purchase return credits and the source of a payment credit only when their schema is there', () => {
    const [before, after] = [false, true].map((there) => sqlOf(depositsSql({ purchaseReturns: there, sourceLink: there })));
    for (const name of ['purchase_returns', 'source_payment_id']) {
      expect(before).not.toContain(name);
      expect(after).toContain(name);
    }
  });

  it('payment-splits binds the control and tax roles and the withheld tax account number', () => {
    const q = paymentSplitsSql();
    expect(q.values).toEqual(expect.arrayContaining(['AR', 'AP', 'VENDOR_DEPOSIT', 'CUSTOMER_DEPOSIT', 'ACCRUED_PAYABLE', 'INVENTORY', 'TAX_INPUT', 'TAX_OUTPUT', '1.5.4', 'CASH']));
    expect(sqlOf(q)).toContain("LIKE ca.\"accountNumber\" || '%'");
  });

  it('sales-totals recomputes Sales Order, quotation and proforma totals with PPN before the header discount', () => {
    const text = sqlOf(salesTotalsSql({ orderPph: true }));
    expect(text).toContain('(t.sub + t.tax - t.pph - d.potongan + d.biaya_lain)');
    expect(text).toContain("SUM(ROUND(l.quantity * l.rate * (1 - l.discount / 100), 2) * COALESCE((to_jsonb(l) ->> 'tax_pct')::numeric, h.tax_pct) / 100)");
    expect(text).toContain("d.grand_total < 0 AND d.status::text <> 'Cancelled'");
  });

  it('sales-totals sums the PPh of Sales Order lines only once the column exists', () => {
    const pphOfOrders = (orderPph: boolean) => /so_t AS \((.*?) AS pph FROM sales_order_items/.exec(sqlOf(salesTotalsSql({ orderPph })))![1];
    expect(pphOfOrders(false)).not.toContain('pph_pct');
    expect(pphOfOrders(true)).toContain('l.pph_pct / 100');
  });

  it('small-remainders binds the upper bound', () => {
    expect(smallRemaindersSql(10000).values).toContain(10000);
  });
});

describe('runSalesPaymentAudit', () => {
  it('reports a section whose columns are missing as not available and does not run it', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'delivery_order_items.sales_order_item_id' }]);
    const results = await runSalesPaymentAudit({ $queryRaw: queryRaw, $executeRaw: vi.fn() } as unknown as Tx, { only: ['so-links'] });
    expect(results).toEqual([{
      id: 'so-links', title: SALES_PAYMENT_AUDIT_SECTIONS.at(-1)!.title, unavailable: ['delivery_orders.sales_order_id'], failed: null, rows: [],
    }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('leaves soft-cancelled allocations in when the column is missing (return-credit)', async () => {
    const queryRaw = vi.fn()
      .mockResolvedValueOnce([
        { name: 'sales_returns.credit_created_amount' }, { name: 'sales_returns.customer_deposit_id' }, { name: 'customer_deposit_applications.is_cancelled' },
      ])
      .mockResolvedValueOnce([{
        key: 'si-1', document: 'SI-1', date: new Date('2301-03-01T17:30:00.000Z'), party: 'C', amount: '5.00', cause: 'credit-above-received', detail: 'd',
      }]);
    const results = await runSalesPaymentAudit({ $queryRaw: queryRaw, $executeRaw: vi.fn() } as unknown as Tx, { only: ['return-credit'] });
    const [strings, ...values] = queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    expect(Prisma.sql(strings, ...values).values).toEqual(expect.arrayContaining(['payment_allocations', 'is_cancelled']));
    expect(sqlOf(queryRaw.mock.calls[1]![0] as Prisma.Sql)).not.toContain('pa.is_cancelled');
    expect(results[0]!.unavailable).toBeNull();
    expect(results[0]!.rows).toEqual([expect.objectContaining({ section: 'return-credit', key: 'si-1', date: '2301-03-02' })]);
  });

  it('probes the optional columns too, adapts the query to them and dates rows by business day', async () => {
    const queryRaw = vi.fn()
      .mockResolvedValueOnce([
        { name: 'payments.refunded_amount' }, { name: 'payments.journal_entry_id' }, { name: 'payment_allocations.invoice_type' },
        { name: 'payment_allocations.is_cancelled' },
      ])
      .mockResolvedValueOnce([{
        key: 'pay-1', document: 'PAY-1', date: new Date('2301-03-01T17:30:00.000Z'), party: 'C', amount: '5.00', cause: 'unallocated-remainder', detail: 'd',
      }]);
    const results = await runSalesPaymentAudit({ $queryRaw: queryRaw, $executeRaw: vi.fn() } as unknown as Tx, { only: ['overpayment'] });
    const [strings, ...values] = queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    expect(Prisma.sql(strings, ...values).values).toEqual(expect.arrayContaining(['payments', 'source_payment_id', 'payment_allocations', 'is_cancelled']));
    const sql = sqlOf(queryRaw.mock.calls[1]![0] as Prisma.Sql);
    expect(sql).toContain('NOT pa.is_cancelled');
    expect(sql).not.toContain('source_payment_id');
    expect(results[0]!.unavailable).toBeNull();
    expect(results[0]!.rows).toEqual([expect.objectContaining({ section: 'overpayment', key: 'pay-1', date: '2301-03-02' })]);
  });

  it('reports a section whose query fails as failed, rolls back to its savepoint and runs the next section', async () => {
    const statements: string[] = [];
    const executeRaw = vi.fn((strings: TemplateStringsArray) => { statements.push(strings.join('')); return Promise.resolve(0); });
    const present = SALES_PAYMENT_AUDIT_SECTIONS.filter((s) => s.id === 'sales-totals' || s.id === 'so-links')
      .flatMap((s) => s.requires).map((r) => ({ name: `${r.table}.${r.column}` }));
    const queryRaw = vi.fn()
      .mockResolvedValueOnce(present)
      .mockRejectedValueOnce(new Error('Raw query failed.\n  column l.amount does not exist'))
      .mockResolvedValueOnce([{ key: 'dol-1', document: 'DO-1', date: null, party: 'C', amount: null, cause: 'so-line-ambiguous-item', detail: 'd' }]);
    const results = await runSalesPaymentAudit({ $queryRaw: queryRaw, $executeRaw: executeRaw } as unknown as Tx, { only: ['sales-totals', 'so-links'] });
    expect(results.map((r) => [r.id, r.failed, r.rows.length])).toEqual([
      ['sales-totals', 'Raw query failed. column l.amount does not exist', 0],
      ['so-links', null, 1],
    ]);
    expect(statements).toEqual([
      'SAVEPOINT sales_payment_audit_section', 'ROLLBACK TO SAVEPOINT sales_payment_audit_section',
      'SAVEPOINT sales_payment_audit_section', 'RELEASE SAVEPOINT sales_payment_audit_section',
    ]);
  });
});

describe('salesPaymentAuditCsv', () => {
  it('writes one header, the rows, and one row per section that is not available or failed', () => {
    const csv = salesPaymentAuditCsv([
      { id: 'deposits', title: 't', unavailable: null, failed: null, rows: [{
        section: 'deposits', cause: 'deposit-balance-negative', key: 'k', document: 'PAY-1', date: '2301-03-02', party: 'CV "A"', amount: '-5.00', detail: 'a, b',
      }] },
      { id: 'so-links', title: 't', unavailable: ['delivery_orders.sales_order_id'], failed: null, rows: [] },
      { id: 'sales-totals', title: 't', unavailable: null, failed: 'column l.amount does not exist', rows: [] },
    ]);
    expect(csv.split('\n')).toEqual([
      'section,cause,key,document,date,party,amount,detail',
      `deposits,deposit-balance-negative,k,PAY-1,2301-03-02,"CV ""A""",'-5.00,"a, b"`,
      'so-links,not-available,,,,,,missing columns: delivery_orders.sales_order_id',
      'sales-totals,failed,,,,,,column l.amount does not exist',
      '',
    ]);
  });
});
