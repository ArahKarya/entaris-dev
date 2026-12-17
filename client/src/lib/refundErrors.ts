// Coded refusals of a sourced refund and of its cancel (server services/paymentRefund.ts, PR-8.P5),
// shown as a translated explanation of what to do next; other errors keep the server's message.
import i18n from '@/i18n';

const REFUND_ERROR_KEYS = {
  REFUND_SOURCE_REQUIRED: 'finance:refundErrors.sourceRequired',
  REFUND_EXCEEDS_SOURCE: 'finance:refundErrors.exceedsSource',
  REFUND_BEFORE_SOURCE: 'finance:refundErrors.beforeSource',
  REFUND_INVOICE_RESETTLED: 'finance:refundErrors.invoiceResettled',
  REFUND_OPENING_CONSUMED: 'finance:refundErrors.openingConsumed',
  REFUND_UNSOURCED_MANUAL: 'finance:refundErrors.unsourcedManual',
  PAYMENT_HAS_ACTIVE_REFUND: 'finance:refundErrors.paymentHasActiveRefund',
} as const;

type RefundErrorCode = keyof typeof REFUND_ERROR_KEYS;
const isRefundErrorCode = (code: unknown): code is RefundErrorCode =>
  typeof code === 'string' && Object.hasOwn(REFUND_ERROR_KEYS, code);

type ApiError = { response?: { data?: { error?: unknown; code?: unknown } } };

/** The translated message of a coded refund refusal, else the server's message, else `fallback`. */
export function refundErrorMessage(err: unknown, fallback: string): string {
  const data = (err as ApiError)?.response?.data;
  if (isRefundErrorCode(data?.code)) return i18n.t(REFUND_ERROR_KEYS[data.code]);
  return typeof data?.error === 'string' && data.error ? data.error : fallback;
}
