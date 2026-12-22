import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import { dailyFinanceResponse, invoiceDpp, outstandingByDocument, type DailyFinance } from '../dailyFinance';
import { AGING_BUCKETS, type AgingBuckets, type AgingReport } from '../agingAsOf';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const JT = 1_000_000;

const buckets = (over: Partial<Record<keyof AgingBuckets, number>> = {}): AgingBuckets =>
  Object.fromEntries(AGING_BUCKETS.map((k) => [k, D(over[k] ?? 0)])) as AgingBuckets;

function aging(side: AgingReport['side'], parties: Array<{ id: string | null; name: string | null; b: Partial<Record<keyof AgingBuckets, number>>; adj?: number; diff?: number }>): AgingReport {
  const rows = parties.map((p) => {
    const bk = buckets(p.b);
    const aged = AGING_BUCKETS.reduce((s, k) => s.add(bk[k]), D(0));
    const total = aged.add(p.adj ?? 0).add(p.diff ?? 0);
    return {
      partyId: p.id, name: p.name, documents: [], buckets: bk, documentsTotal: aged, opening: D(0), openingDay: null,
      adjustments: D(p.adj ?? 0), difference: D(p.diff ?? 0), gl: total, total,
    };
  });
  const sumOf = (f: (r: (typeof rows)[number]) => Prisma.Decimal) => rows.reduce((s, r) => s.add(f(r)), D(0));
  return {
    side, asOf: '2416-03-05', parties: rows,
    totals: {
      buckets: Object.fromEntries(AGING_BUCKETS.map((k) => [k, sumOf((r) => r.buckets[k])])) as AgingBuckets,
      documents: sumOf((r) => r.documentsTotal), opening: D(0), adjustments: sumOf((r) => r.adjustments), difference: sumOf((r) => r.difference), gl: sumOf((r) => r.gl),
    },
  };
}

const noDeposits = { parties: [], deposited: D(0), applied: D(0), refunded: D(0), remaining: D(0) };

describe('invoiceDpp', () => {
  it('is the lines less the header discount plus other charges, without PPN or PPh', () => {
    expect(invoiceDpp({ potongan: 0, biayaLain: 0, items: [{ amount: 10 * JT, taxPct: 11, pphPct: 0 }] }).toFixed(2)).toBe('10000000.00');
    expect(invoiceDpp({
      potongan: D(500_000), biayaLain: '100000',
      items: [{ amount: D(6 * JT), taxPct: D(11), pphPct: D(2) }, { amount: '4000000', taxPct: '11', pphPct: '0' }],
    }).toFixed(2)).toBe('9600000.00');
  });
});

describe('outstandingByDocument', () => {
  it('maps each aged document id to what was left on it at the end of the day', () => {
    const report = aging('RECEIVABLE', [{ id: 'c1', name: 'CV A', b: { current: 7 * JT } }]);
    const doc = { id: 'si-1', outstanding: D(7.1 * JT) } as AgingReport['parties'][number]['documents'][number];
    const withDoc: AgingReport = { ...report, parties: report.parties.map((p) => ({ ...p, documents: [doc] })) };
    const left = outstandingByDocument(withDoc);
    expect(left.get('si-1')?.toFixed(2)).toBe('7100000.00');
    expect(left.has('si-settled')).toBe(false);
  });
});

describe('dailyFinanceResponse', () => {
  const finance: DailyFinance = {
    cash: {
      balances: [{ accountId: 'a1', accountNumber: '1.1.2', accountName: 'Bank', balance: D('12500000.005') }],
      totalIn: D(7 * JT), totalOut: D(5 * JT),
      paymentsIn: [{ paymentNumber: 'PAY-1', partyName: 'CV A', accountName: 'Bank', amount: D(6 * JT) }],
      paymentsOut: [{ paymentNumber: 'PAY-2', partyName: 'CV B', accountName: 'Bank', amount: D(5 * JT) }],
    },
    receivable: aging('RECEIVABLE', [
      { id: 'c1', name: 'CV A', b: { current: 2 * JT, d31to60: 3 * JT } },
      { id: 'c2', name: 'CV Z', b: {} },
      { id: null, name: null, b: {}, diff: 400_000 },
    ]),
    payable: aging('PAYABLE', [{ id: 's1', name: 'UD B', b: { over90: 1 * JT }, adj: -100_000 }]),
    vendorDeposits: { parties: [{ partyId: 's1', name: 'UD B', balance: D(25 * JT) }], deposited: D(30 * JT), applied: D(3 * JT), refunded: D(2 * JT), remaining: D(25 * JT) },
    customerDeposits: { ...noDeposits, parties: [{ partyId: null, name: null, balance: D(1 * JT) }], deposited: D(1 * JT), remaining: D(1 * JT) },
  };
  const r = dailyFinanceResponse(finance, 3, 'Tanpa pihak');

  it('cash: ledger totals, the listed payments and the difference row for what they do not carry', () => {
    expect(r.finance.summary).toEqual({ totalIn: 7 * JT, totalOut: 5 * JT, netCashFlow: 2 * JT, otherIn: 1 * JT, otherOut: 0, totalCash: 12_500_000.01 });
    expect(r.finance.cashBankBalances).toEqual([{ accountId: 'a1', accountNumber: '1.1.2', accountName: 'Bank', balance: 12_500_000.01 }]);
    expect(r.finance.manualJournals).toBe(3);
    expect(r.finance.paymentsIn).toEqual([{ paymentNumber: 'PAY-1', partyName: 'CV A', amount: 6 * JT, accountName: 'Bank' }]);
  });

  it('aging per party id, largest first, the GL difference unaged; the row without a party is named', () => {
    expect(r.receivables.byCustomer).toEqual([
      { partyId: 'c1', customerName: 'CV A', current: 2 * JT, d1_30: 0, d31_60: 3 * JT, d61_90: 0, d91_plus: 0, unaged: 0, total: 5 * JT },
      { partyId: null, customerName: 'Tanpa pihak', current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, unaged: 400_000, total: 400_000 },
    ]);
    expect(r.receivables.summary).toEqual({ totalOutstanding: 5_400_000, totalOverdue: 3 * JT, unaged: 400_000, totalCustomers: 2 });
    expect(r.payables.bySupplier[0]).toMatchObject({ supplierName: 'UD B', d91_plus: 1 * JT, unaged: -100_000, total: 900_000 });
    expect(r.payables.summary).toEqual({ totalOutstanding: 900_000, totalOverdue: 1 * JT, unaged: -100_000, totalSuppliers: 1 });
  });

  it('deposits per party with the ledger split of the summary', () => {
    expect(r.vendorDeposits).toEqual({
      deposits: [{ partyId: 's1', supplierName: 'UD B', remaining: 25 * JT }],
      summary: { totalDeposits: 30 * JT, totalApplied: 3 * JT, totalRefunded: 2 * JT, totalRemaining: 25 * JT },
    });
    expect(r.customerDeposits.deposits).toEqual([{ partyId: null, customerName: 'Tanpa pihak', remaining: 1 * JT }]);
  });
});
