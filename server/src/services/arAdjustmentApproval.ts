// Approval gate of "Tutup sisa" (SalesInvoiceCloseRemainder): a role without approval.bypass queues
// the close instead of posting it (project rule: a new financial action on an existing document goes
// through needsApproval with its own edit type). The queue runs the close's own check
// (assertRemainderClosable) without locks, so a request bound to fail never enters it, and stores
// the outstanding it saw as `amount`: the approval runs closeInvoiceRemainderInTx with that amount,
// so a payment in between is refused with AR_ADJUSTMENT_AMOUNT_CHANGED.

import type { Prisma } from '@prisma/client';
import { translateLabel } from '../i18n/translateFields';
import { BusinessError } from '../utils/errors';
import type { Language } from '../utils/language';
import { assertRemainderClosable, type CloseRemainderInput } from './arAdjustment';
import type { ApprovalComparison } from './approvalEditRequests';

type Tx = Prisma.TransactionClient;
type Client = typeof import('../lib/prisma').prisma;

export interface CloseRemainderBefore {
  kind: 'SalesInvoiceCloseRemainder';
  invoiceNumber: string;
  customerName: string;
  grandTotal: number;
  outstanding: number;
}

interface CloseRemainderBody {
  date?: unknown;
  amount?: unknown;
  reason?: unknown;
}

/** Checks a close request as the close would and returns what the queue stores. */
export async function prepareCloseRemainderApproval(db: Client, invoiceId: string, body: CloseRemainderInput) {
  return db.$transaction(async (tx: Tx) => {
    const invoice = await tx.salesInvoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true, invoiceNumber: true, date: true, status: true, outstanding: true, grandTotal: true,
        customer: { select: { name: true } },
      },
    });
    if (!invoice) throw new BusinessError('Invoice tidak ditemukan.');
    const { amount } = await assertRemainderClosable(tx, invoice, body);
    const before: CloseRemainderBefore = {
      kind: 'SalesInvoiceCloseRemainder',
      invoiceNumber: invoice.invoiceNumber,
      customerName: invoice.customer.name,
      grandTotal: Number(invoice.grandTotal),
      outstanding: amount.toNumber(),
    };
    return {
      number: invoice.invoiceNumber,
      before,
      amount: amount.toNumber(),
      summary: `tutup sisa Rp ${amount.toNumber().toLocaleString('id-ID')}`,
      stored: { amount: amount.toFixed(2) },
    };
  });
}

/** Stands in for the date of a close that names none. */
const TODAY_ON_APPROVAL = 'hari ini saat disetujui';

export function buildCloseRemainderComparison(before: CloseRemainderBefore, rawBody: Record<string, unknown>, lang: Language | null = null): ApprovalComparison {
  const body = rawBody as CloseRemainderBody;
  const amount = Number(body.amount ?? before.outstanding);
  return {
    title: 'Tutup Sisa Invoice Penjualan',
    targetNumber: before.invoiceNumber,
    targetType: 'SalesInvoice',
    targetId: null,
    amountLabel: 'Sisa yang ditutup',
    sections: [
      {
        title: 'Ringkasan',
        rows: [
          { label: 'Customer', before: before.customerName, after: before.customerName, kind: 'text', changed: false },
          { label: 'Total invoice', before: before.grandTotal, after: before.grandTotal, kind: 'currency', changed: false },
          {
            label: 'Sisa tagihan', before: before.outstanding, after: 0, kind: 'currency', changed: before.outstanding !== 0,
            note: 'Ditutup sebagai penyesuaian piutang (DR Pembulatan / CR Piutang). Persetujuan ditolak bila sisa tagihan berubah.',
          },
          { label: 'Jumlah penyesuaian', before: 0, after: amount, kind: 'currency', changed: amount !== 0 },
          { label: 'Tanggal', before: null, after: typeof body.date === 'string' ? body.date : lang === 'en' ? translateLabel(TODAY_ON_APPROVAL) : TODAY_ON_APPROVAL, kind: 'date', changed: false },
          { label: 'Alasan', before: null, after: String(body.reason ?? ''), kind: 'text', changed: false },
        ],
      },
    ],
  };
}
