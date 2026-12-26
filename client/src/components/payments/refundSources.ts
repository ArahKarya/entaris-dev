import api from '@/lib/api';
import { DOCUMENT_PICKER_LIMIT, type DocumentPage } from '@/hooks/useDocumentPicker';

/** What a refund can give back: a payment of the party, or the rest of one of its deposits. */
export interface RefundSource {
  id: string;
  kind: 'direct' | 'deposit';
  paymentNumber: string;
  date: string;
  remaining: number;
}

interface PaymentRow {
  id: string;
  paymentNumber: string;
  referenceNo?: string | null;
  date: string;
  status: string;
  amount?: string | number;
  remaining?: string | number;
}

interface RefundSourceQuery {
  /** Refund from a Supplier (payments out) instead of to a Customer (receipts). */
  vendor: boolean;
  partyId: string;
  /** Also list deposits (needs deposit.refund). */
  deposits: boolean;
  search: string;
}

const toSource = (p: PaymentRow, kind: RefundSource['kind'], remaining: string | number | undefined): RefundSource => ({
  id: p.id, kind, paymentNumber: p.paymentNumber, date: p.date, remaining: Number(remaining ?? 0),
});

/** Payments are searched on the server; a party's deposits come whole, so they are matched here. */
export async function fetchRefundSources({ vendor, partyId, deposits, search }: RefundSourceQuery): Promise<DocumentPage<RefundSource>> {
  const [direct, deposit] = await Promise.all([
    api.get('/payments', {
      params: {
        partyId, paymentType: vendor ? 'Pay' : 'Receive', status: 'Submitted',
        search: search || undefined, limit: DOCUMENT_PICKER_LIMIT,
      },
    }),
    deposits ? api.get(vendor ? '/vendor-deposits' : '/customer-deposits', { params: { partyId } }) : null,
  ]);
  const paid = (direct.data.data as PaymentRow[]).map((p) => toSource(p, 'direct', p.amount));
  const wanted = search.toLowerCase();
  const open = ((deposit?.data.data ?? []) as PaymentRow[])
    .filter((d) => d.status === 'Submitted' && Number(d.remaining ?? 0) > 0)
    .filter((d) => `${d.paymentNumber} ${d.referenceNo ?? ''}`.toLowerCase().includes(wanted))
    .map((d) => toSource(d, 'deposit', d.remaining));
  return { data: [...open, ...paid], total: open.length + Number(direct.data.total ?? paid.length) };
}
