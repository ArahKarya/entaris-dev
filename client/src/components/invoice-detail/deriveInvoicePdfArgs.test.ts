import { describe, expect, it } from 'vitest';
import { deriveInvoicePdfArgs } from './deriveInvoicePdfArgs';

const pay = (n: string, status: string, allocated: number) => ({
  allocatedAmount: allocated,
  payment: {
    paymentNumber: n,
    status,
    date: '2026-10-10',
    amount: allocated,
    referenceNo: null,
    notes: null,
    account: { accountNumber: '1.1.3', name: 'Bank', rootType: 'ASSET' },
    splits: [],
  },
});

describe('deriveInvoicePdfArgs', () => {
  it('sales: pisahkan tunai vs deposit, abaikan pembayaran batal & deposit batal', () => {
    const r = deriveInvoicePdfArgs('sales', {
      grandTotal: 1000,
      outstanding: 300,
      customer: { name: 'CV A', customerDepositBalance: '250' },
      items: [{ itemName: 'x' }],
      paymentAllocations: [pay('PAY-1', 'Posted', 500), pay('PAY-2', 'Cancelled', 999)],
      depositApplications: [
        { appliedAmount: 200, isCancelled: false },
        { appliedAmount: 777, isCancelled: true },
      ],
    });
    expect(r.paidFromDeposit).toBe(200);
    expect(r.paidFromCash).toBe(500);
    expect(r.outstanding).toBe(300);
    expect(r.partyDepositBalance).toBe(250);
    expect(r.paymentBreakdown.map((p: { paymentNumber: string }) => p.paymentNumber)).toEqual(['PAY-1']);
    expect(r.party.name).toBe('CV A');
  });

  it('sales: a closed remainder (active receivable adjustment) is not counted as cash received', () => {
    const r = deriveInvoicePdfArgs('sales', {
      grandTotal: 100_000,
      outstanding: 0,
      customer: { name: 'CV A' },
      paymentAllocations: [pay('PAY-1', 'Posted', 93_500)],
      depositApplications: [],
      arAdjustments: [
        { id: 'a1', amount: '6500', status: 'Submitted' },
        { id: 'a2', amount: '4000', status: 'Cancelled' },
      ],
    });
    expect(r.paidFromAdjustment).toBe(6_500);
    expect(r.paidFromCash).toBe(93_500);
  });

  it('purchase: pakai supplier & depositBalance; tak pernah negatif', () => {
    const r = deriveInvoicePdfArgs('purchase', {
      grandTotal: 100,
      outstanding: 0,
      supplier: { name: 'PT B', depositBalance: 40 },
      depositApplications: [{ appliedAmount: 150, isCancelled: false }],
    });
    expect(r.party.name).toBe('PT B');
    expect(r.partyDepositBalance).toBe(40);
    expect(r.paidFromCash).toBe(0);
    expect(r.items).toEqual([]);
  });

  it('sales: a return that settled the invoice is not cash received (UI audit finding 6)', () => {
    const r = deriveInvoicePdfArgs('sales', {
      grandTotal: 14_760_225,
      outstanding: 0,
      customer: { name: 'CV A' },
      paymentAllocations: [pay('PAY-1', 'Posted', 4_000_000)],
      depositApplications: [{ appliedAmount: 5_000_000, isCancelled: false }],
      salesReturns: [
        { returnNumber: 'RN-1', status: 'Submitted', arReducedAmount: '5760225', creditCreatedAmount: '0' },
        { returnNumber: 'RN-2', status: 'Cancelled', arReducedAmount: '900', creditCreatedAmount: '0' },
        { returnNumber: 'RN-3', status: 'Submitted', arReducedAmount: '0', creditCreatedAmount: '100' },
      ],
    });
    expect(r).toMatchObject({ paidFromCash: 4_000_000, paidFromDeposit: 5_000_000, paidFromReturns: 5_760_225, returnNumbers: ['RN-1'] });
  });

  it('purchase: a cancelled invoice without an active payment was not paid; a return counts apart', () => {
    const cancelled = { grandTotal: 4_528_800, outstanding: 0, status: 'Cancelled', paymentAllocations: [pay('PAY-1', 'Cancelled', 4_528_800)] };
    expect(deriveInvoicePdfArgs('purchase', cancelled).paidFromCash).toBe(0);
    const returned = { grandTotal: 1000, outstanding: 400, purchaseReturns: [{ returnNumber: 'RB-1', status: 'Submitted', apReducedAmount: '600' }] };
    expect(deriveInvoicePdfArgs('purchase', returned)).toMatchObject({ paidFromCash: 0, paidFromReturns: 600, returnNumbers: ['RB-1'] });
  });

  it('carries the isCash flags of the payment and split accounts to the PDF (E4-R13)', () => {
    const r = deriveInvoicePdfArgs('sales', {
      grandTotal: 60,
      outstanding: 0,
      paymentAllocations: [{
        allocatedAmount: 60,
        payment: {
          paymentNumber: 'PAY-1', status: 'Submitted', date: '2310-03-10', amount: 100,
          account: { accountNumber: '1.1.1', name: 'Kas', rootType: 'ASSET', isCash: true },
          splits: [
            { amount: 99, account: { accountNumber: '1.1.1', name: 'Kas', rootType: 'ASSET', isCash: true } },
            { amount: 1, account: { accountNumber: '6.10', name: 'Komisi', rootType: 'EXPENSE', isCash: false } },
          ],
        },
      }],
    });
    const [p] = r.paymentBreakdown;
    expect(p.primaryAccount.isCash).toBe(true);
    expect(p.splits.map((s: { accountNumber: string; isCash: boolean }) => [s.accountNumber, s.isCash])).toEqual([['1.1.1', true], ['6.10', false]]);
  });

  it('purchase: kredit Supplier dari revisi harga ditandai isRevisionCredit', () => {
    const r = deriveInvoicePdfArgs('purchase', {
      grandTotal: 2000,
      outstanding: 0,
      supplier: { name: 'PT B', depositBalance: 1000 },
      paymentAllocations: [
        pay('PAY-1', 'Posted', 3000),
        { ...pay('PAY-2', 'Submitted', -1000), isRevisionCredit: true },
      ],
    });
    expect(r.paymentBreakdown.map((p: { paymentNumber: string; isRevisionCredit?: boolean }) => [p.paymentNumber, p.isRevisionCredit]))
      .toEqual([['PAY-1', false], ['PAY-2', true]]);
  });
});
