// Summaries of the tools that decide about a rest (requestFamilyTable.ts): closing or reopening what a Surat
// Jalan has left to bill, and what happens to money paid too much. Quantities and values come from the plan
// the route itself posts with; the reason is text of whoever filled it in, and stays apart.

import type { InvoiceStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { CloseDeliveryRestSchema, prepareDeliveryRestApproval, ReopenDeliveryRestSchema, type RestRequest } from '../services/deliveryRestRequest';
import { RestDecisionSchema } from '../services/paymentRestSchema';
import { businessDay } from '../utils/periodGuard';
import { ids, money, namesOf, oneLine, parseBody, qtyText, refused, type CallInput } from './requestFamilies';
import type { BoundFamily, BoundSummary } from './requestFamilyTable';

const deliveryRest = (request: (input: CallInput) => RestRequest) => async (input: CallInput): Promise<BoundSummary> => {
  const wanted = request(input);
  const { number, before } = await prepareDeliveryRestApproval(prisma, String(input.args.id), wanted);
  // A closing tells what it gives up, the value of the rest plus its VAT, as the Approvals screen does (restValue).
  // A reopening tells the VAT it takes back, the only thing posted (deliveryClose.ts).
  const total = new Decimal(before.total ?? before.vat);
  const rincian = before.net !== undefined && before.restVat !== undefined && !new Decimal(before.restVat).isZero()
    ? [{ kode: 'subtotal' as const, jumlah: money(before.net) }, { kode: 'ppn' as const, jumlah: money(before.restVat) }] : [];
  return {
    ...(total.isZero() ? { state: 'tanpa_nilai' } : { state: 'rupiah', total }),
    ...(rincian.length ? { rincian } : {}),
    pihak: oneLine(before.customerName),
    ...(wanted.date ? { tanggal: wanted.date } : {}),
    rujukan: [{ jenis: 'Surat Jalan', nomor: number, ...(total.isZero() ? {} : { jumlah: money(total) }) }],
    // The name was typed on the note.
    lines: before.lines.map((l) => ({ qty: qtyText(l.quantity), satuan: oneLine(l.unit), teks: oneLine(l.itemName) })),
    fixed: [before.closeKind, before.vat, before.closedDay],
    states: ['date', 'lines', 'closureId'],
  };
};

const OPEN_STATUSES: InvoiceStatus[] = ['Submitted', 'PartiallyPaid', 'Overdue'];

/** The Invoice the rest moves to, only when it is one of the same party. */
async function targetInvoice(paymentType: string, partyId: string, id: string): Promise<{ invoiceNumber: string; outstanding: { toString(): string } }> {
  const query = { where: { id, partyId, status: { in: OPEN_STATUSES } }, select: { invoiceNumber: true, outstanding: true } };
  const found = await (paymentType === 'Receive' ? prisma.salesInvoice.findFirst(query) : prisma.purchaseInvoice.findFirst(query));
  if (!found) throw refused();
  return found;
}

async function paymentRest(input: CallInput): Promise<BoundSummary> {
  const body = parseBody(RestDecisionSchema, input);
  const payment = await prisma.payment.findUnique({ where: { id: String(input.args.id) }, select: { paymentNumber: true, paymentType: true, partyId: true, amount: true, status: true, date: true } });
  if (!payment || payment.status !== 'Submitted' || !['Receive', 'Pay'].includes(payment.paymentType)) throw refused();
  const [names, target] = await Promise.all([
    namesOf(payment.partyId, [], ids([body.accountId])),
    body.targetInvoiceId ? targetInvoice(payment.paymentType, payment.partyId, body.targetInvoiceId) : null,
  ]);
  const account = names.account(body.accountId);
  // Money of a customer goes back out, money of a supplier comes back in.
  const direction = payment.paymentType === 'Receive' ? 'keluar' as const : 'masuk' as const;
  return {
    state: 'rupiah', total: new Decimal(body.amount), pihak: names.party,
    ...(account ? { akun: [{ akun: account, arah: direction }] } : {}),
    rujukan: [
      { jenis: 'Pembayaran', nomor: payment.paymentNumber, jumlah: money(payment.amount.toString()) },
      ...(target ? [{ jenis: 'Invoice tujuan', nomor: target.invoiceNumber, jumlah: money(target.outstanding.toString()) }] : []),
    ],
    fixed: [businessDay(payment.date), body.decision],
    states: ['amount', 'targetInvoiceId', ...(account ? ['accountId'] : [])],
  };
}

export const REST_FAMILIES: Readonly<Record<string, BoundFamily>> = {
  do_close_remainder: { read: deliveryRest((input) => ({ ...parseBody(CloseDeliveryRestSchema, input), action: 'close' })) },
  do_reopen_remainder: { read: deliveryRest((input) => ({ ...parseBody(ReopenDeliveryRestSchema, input), action: 'reopen' })) },
  pay_rest_decide: { read: paymentRest },
};
