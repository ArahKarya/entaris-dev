/**
 * Every action on a payment request answers with its new state, without the relations and the allowed
 * actions of GET /payment-requests/:id. The open detail takes the state from that answer at once, so
 * a slow or failed re-read never leaves "Draf" on a request that was sent.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { PaymentRequestActions, PaymentRequestDetail } from './payment-request';

const STATE_FIELDS = [
  'status', 'submittedAt', 'directorRole', 'lastNote', 'paidAt', 'paymentDate', 'paymentReference',
  'settlementStatus', 'settlementSubmittedAt', 'settlementLastNote', 'settlementDate', 'settlementRealized', 'settledAt',
] as const satisfies ReadonlyArray<keyof PaymentRequestDetail>;

/** Nothing is offered until the server says what the new state allows. */
const noActions = (actions: PaymentRequestActions): PaymentRequestActions => ({
  edit: false, submit: false, decide: false, step: null, verify: false, pay: false, cancel: false, cancelPayment: false,
  viewJournal: actions.viewJournal,
  settlement: { edit: false, decide: false, step: null, post: false, cancelPosting: false },
});

export function withAnswer(detail: PaymentRequestDetail, answer: Partial<PaymentRequestDetail>): PaymentRequestDetail {
  const state = Object.fromEntries(STATE_FIELDS.filter((key) => answer[key] !== undefined).map((key) => [key, answer[key]]));
  return { ...detail, ...state, actions: noActions(detail.actions) };
}

/** Puts the answer in the cached detail. Call it before invalidating the payment request queries. */
export async function storeAnswer(qc: QueryClient, id: string, answer: Partial<PaymentRequestDetail> | undefined): Promise<void> {
  const queryKey = ['payment-requests', 'detail', id];
  // A first read still under way holds the state before the action, and an invalidation does not restart it.
  await qc.cancelQueries({ queryKey });
  if (answer?.status) {
    qc.setQueryData<PaymentRequestDetail>(queryKey, (detail) => detail && withAnswer(detail, answer));
  }
}
