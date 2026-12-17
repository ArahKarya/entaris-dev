import { can, cap } from '@/lib/permissions';

/**
 * A cash refund of a deposit is a Payment: the server lets it through only with edit on the payment
 * module and the deposit.refund right (routes/*Deposits.ts cashRefundGate). An offset alone needs
 * neither, so callers hide only the cash part.
 */
export function canRefundDepositCash(): boolean {
  return can('payment', 'edit') && cap('deposit.refund');
}
