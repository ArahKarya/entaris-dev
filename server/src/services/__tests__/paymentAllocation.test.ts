import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { planPaymentAllocationInTx, type ExplicitAllocationInput } from '../paymentAllocation';

// The invoices a tx returns; FIFO asks findMany in order, the explicit path by id.
interface Row { id: string; invoiceNumber: string; partyId: string; status: string; date: Date; outstanding: Prisma.Decimal }

const row = (id: string, day: string, outstanding: number, over: Partial<Row> = {}): Row => ({
  id, invoiceNumber: `INV-${id}`, partyId: 'P1', status: 'Submitted', date: new Date(`${day}T00:00:00.000+07:00`),
  outstanding: new Prisma.Decimal(outstanding), ...over,
});

function fakeTx(rows: Row[]) {
  const findMany = async ({ where }: { where: { id?: { in: string[] } } }) =>
    where.id ? rows.filter((r) => where.id!.in.includes(r.id)) : rows;
  return { salesInvoice: { findMany }, purchaseInvoice: { findMany } } as unknown as Prisma.TransactionClient;
}

const plan = (rows: Row[], amount: number, explicit?: ExplicitAllocationInput[], day = '2307-10-05') =>
  planPaymentAllocationInTx(fakeTx(rows), {
    side: 'RECEIVABLE', partyId: 'P1', paymentDate: new Date(`${day}T00:00:00.000+07:00`), amount, explicit,
  });

const summary = (p: { lines: { invoiceId: string; amount: Decimal }[]; remainder: Decimal }) =>
  ({ lines: p.lines.map((l) => [l.invoiceId, l.amount.toNumber()]), remainder: p.remainder.toNumber() });

describe('planPaymentAllocationInTx', () => {
  it('FIFO skips an invoice dated after the payment and keeps the order it was given', async () => {
    const rows = [row('A', '2307-10-01', 5), row('B', '2307-10-10', 5), row('C', '2307-10-04', 5)];
    expect(summary(await plan(rows, 8))).toEqual({ lines: [['A', 5], ['C', 3]], remainder: 0 });
    expect(summary(await plan(rows, 12))).toEqual({ lines: [['A', 5], ['C', 5]], remainder: 2 });
  });

  it('an invoice dated the payment day counts, whatever the time of day', async () => {
    const rows = [row('A', '2307-10-05', 5, { date: new Date('2307-10-05T16:30:00.000Z') })];
    // 16:30 UTC is 23:30 WIB on 5 Oct, the payment's business day.
    expect(summary(await plan(rows, 5))).toEqual({ lines: [['A', 5]], remainder: 0 });
  });

  it('explicit lines are taken as given, with no FIFO for the rest; [] allocates nothing', async () => {
    const rows = [row('A', '2307-10-01', 5), row('B', '2307-10-02', 5)];
    expect(summary(await plan(rows, 8, [{ invoiceId: 'B', amount: 5 }]))).toEqual({ lines: [['B', 5]], remainder: 3 });
    expect(summary(await plan(rows, 8, []))).toEqual({ lines: [], remainder: 8 });
  });

  it('refuses shape errors before reading any invoice', async () => {
    const rows: Row[] = [];
    await expect(plan(rows, 5, [{ invoiceId: 'A', amount: 0 }])).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_INVALID' });
    await expect(plan(rows, 5, [{ invoiceType: 'PurchaseInvoice', invoiceId: 'A', amount: 1 }])).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_INVALID' });
    await expect(plan(rows, 5, [{ invoiceId: 'A', amount: 1 }, { invoiceId: 'A', amount: 1 }])).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_DUPLICATE' });
    await expect(plan(rows, 5, [{ invoiceId: 'A', amount: 3 }, { invoiceId: 'B', amount: 2.01 }])).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_EXCEEDS_AMOUNT' });
  });

  it('refuses an invoice that cannot take the line', async () => {
    const rows = [
      row('OTHER', '2307-10-01', 5, { partyId: 'P2' }),
      row('PAID', '2307-10-01', 0, { status: 'Paid' }),
      row('EMPTY', '2307-10-01', 0.01),
      row('LATE', '2307-10-06', 5),
      row('OPEN', '2307-10-01', 5),
    ];
    const one = (invoiceId: string, amount = 1) => plan(rows, 10, [{ invoiceId, amount }]);
    await expect(one('MISSING')).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_INVOICE_NOT_FOUND' });
    await expect(one('OTHER')).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_PARTY_MISMATCH' });
    await expect(one('PAID')).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_INVOICE_NOT_OPEN' });
    await expect(one('EMPTY', 0.01)).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_INVOICE_NOT_OPEN' });
    await expect(one('LATE')).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_AFTER_PAYMENT' });
    await expect(one('OPEN', 5.01)).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING' });
    expect(summary(await one('OPEN', 5))).toEqual({ lines: [['OPEN', 5]], remainder: 5 });
  });
});
