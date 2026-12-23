import type { PaymentRequestDetail } from './payment-request';

/** A cash advance of 5 jt paid 20 Dec 2026, settled in two months (test data only). */
export function advanceDetail(over: Partial<PaymentRequestDetail> = {}): PaymentRequestDetail {
  return {
    id: 'pr-1', number: 'PP-202612-0001', status: 'PAID', requesterId: 'u-1',
    requester: { id: 'u-1', fullName: 'Budi', email: 'budi@example.com' }, supervisor: null,
    type: {
      id: 't-um', code: 'UM', name: 'Uang Muka Operasional', kind: 'CASH_ADVANCE', description: null, defaultExpenseAccountId: null,
      requiresAttachment: false, requiresSettlement: true, isActive: true, sortOrder: 1,
    },
    department: null, payeeKind: 'EMPLOYEE', party: null, payeeName: 'Budi', vendorInvoiceNo: null, bankName: null, bankAccountNo: null, bankAccountHolder: null,
    purpose: 'Kunjungan customer', neededBy: null, totalAmount: '5000000.00', directorRole: null, lastNote: null,
    createdAt: '2026-12-18T03:00:00.000Z', submittedAt: '2026-12-18T03:00:00.000Z', paidAt: '2026-12-20T03:00:00.000Z',
    paymentDate: '2026-12-20T00:00:00.000Z', paymentReference: null,
    travelDestination: null, travelStartDate: null, travelEndDate: null, travelParticipants: null,
    settlementStatus: 'OPEN', settlementNote: null, settlementDeadline: null, settlementSubmittedAt: null, settlementLastNote: null,
    settlementDate: null, settlementRealized: null, settlementReference: null, settledAt: null, settlementSupervisor: null,
    settlementCashAccount: null, settlementJournal: null, settlementLines: [], journals: [], advanceAge: null, cashAccount: null, paidBy: null,
    journalEntry: { id: 'je-pay', entryNumber: 'JV-202612-0001', status: 'Posted' },
    lines: [{
      id: 'l-1', lineNo: 1, description: 'Perjalanan', amount: '5000000.00', expenseAccountId: null, expenseAccount: null,
      expenseDate: null, category: null, quantity: null, unitAmount: null,
    }],
    attachments: [], history: [],
    actions: {
      edit: false, submit: false, decide: false, step: null, verify: false, pay: false, cancel: false, cancelPayment: false, viewJournal: true,
      settlement: { edit: true, decide: false, step: null, post: false, cancelPosting: false },
    },
    ...over,
  };
}

const line = { category: null, plannedLineId: null, expenseAccountId: 'a-61', expenseAccount: { id: 'a-61', accountNumber: '6.1', name: 'Perjalanan Dinas' } };

/** Spent in December and January, posted 10 January; the December journal moved to 1 January. */
export const settledInTwoMonths: Partial<PaymentRequestDetail> = {
  settlementStatus: 'SETTLED', settledAt: '2027-01-10T03:00:00.000Z', settlementDate: '2027-01-10T00:00:00.000Z', settlementRealized: '5000000.00',
  settlementLines: [
    { ...line, id: 's-1', lineNo: 1, description: 'Hotel', expenseDate: '2026-12-22T00:00:00.000Z', amount: '3000000.00' },
    { ...line, id: 's-2', lineNo: 2, description: 'Bensin', expenseDate: '2027-01-05T00:00:00.000Z', amount: '2000000.00' },
  ],
  settlementJournal: { id: 'je-2', entryNumber: 'JV-202701-0009', status: 'Posted' },
  journals: [
    { id: 'j-1', kind: 'SETTLEMENT', originDay: '2026-12-31T00:00:00.000Z', journalEntry: { entryNumber: 'JV-202701-0008', date: '2027-01-01T00:00:00.000Z', status: 'Posted' } },
    { id: 'j-2', kind: 'SETTLEMENT', originDay: '2027-01-10T00:00:00.000Z', journalEntry: { entryNumber: 'JV-202701-0009', date: '2027-01-10T00:00:00.000Z', status: 'Posted' } },
  ],
};

/** 3 jt spent in September, booked on approval and ready to pay. */
export const accruedReimbursement: Partial<PaymentRequestDetail> = {
  status: 'APPROVED', paidAt: null, paymentDate: null, settlementStatus: null, journalEntry: null, totalAmount: '3000000.00',
  type: { ...advanceDetail().type, id: 't-rb', code: 'RB', name: 'Penggantian Biaya', kind: 'REIMBURSEMENT', requiresSettlement: false },
  lines: [{ ...advanceDetail().lines[0]!, amount: '3000000.00', expenseAccountId: 'a-61', expenseAccount: line.expenseAccount, expenseDate: '2026-09-25T00:00:00.000Z' }],
  accrual: { payFrom: '2026-09-30', account: { id: 'a-228', accountNumber: '2.2.8', name: 'Hutang Reimburse Karyawan' } },
  journals: [{ id: 'j-1', kind: 'ACCRUAL', originDay: '2026-09-30T00:00:00.000Z', journalEntry: { entryNumber: 'JV-202609-0004', date: '2026-09-30T00:00:00.000Z', status: 'Posted' } }],
};

/** 2 jt of a purchase invoice of 5 jt, ready to pay. */
export const invoicePayment: Partial<PaymentRequestDetail> = {
  status: 'APPROVED', paidAt: null, paymentDate: null, settlementStatus: null, journalEntry: null, totalAmount: '2000000.00', lines: [],
  type: { ...advanceDetail().type, id: 't-vp', code: 'VP', name: 'Pembayaran Supplier', kind: 'VENDOR_PAYMENT', requiresSettlement: false },
  payeeKind: 'VENDOR', party: { id: 'p-1', name: 'CV Angkut Jaya' }, payeeName: 'CV Angkut Jaya', payment: null,
  purchaseInvoice: { id: 'pi-1', invoiceNumber: 'PI-202609-0003', date: '2026-09-20T00:00:00.000Z', status: 'Submitted', grandTotal: '5000000.00', outstanding: '5000000.00' },
};

/** A vendor bill of 5 jt ready to pay that looks like an open purchase invoice. */
export const duplicateVendorBill: Partial<PaymentRequestDetail> = {
  status: 'APPROVED', paidAt: null, paymentDate: null, settlementStatus: null, journalEntry: null,
  type: { ...advanceDetail().type, id: 't-vp', code: 'VP', name: 'Pembayaran Supplier', kind: 'VENDOR_PAYMENT', requiresSettlement: false },
  payeeKind: 'VENDOR', party: { id: 'p-1', name: 'CV Angkut Jaya' }, payeeName: 'CV Angkut Jaya', vendorInvoiceNo: 'INV-77',
  lines: [{ ...advanceDetail().lines[0]!, expenseAccountId: 'a-61', expenseAccount: line.expenseAccount, expenseDate: '2026-09-25T00:00:00.000Z' }],
  duplicateBills: [{ id: 'pi-1', invoiceNumber: 'PI-202609-0003', date: '2026-09-20', grandTotal: '5000000.00', outstanding: '5000000.00' }],
};
