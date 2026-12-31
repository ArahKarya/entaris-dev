// Checks of lane L10 (step 12): overpayments and returns before billing.
import type { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import type { LaneChecks } from './types';

export const PAYMENT_REST_LEFT = 'payment-rest-left';

/**
 * Rests a decision leaves where it is (tab Kelebihan Bayar): they stay a balance of the party. Named once, in the
 * month of the later of the payment date and the decision, since a rest may stay for good and is often left months
 * after its payment, when that month is locked. Amount = what is left.
 */
const restsLeft: CloseCheck = {
  id: PAYMENT_REST_LEFT,
  severity: 'warn',
  async run(tx, { gte, lt }) {
    const where: Prisma.PaymentRestDecisionWhereInput = {
      decision: 'leave', cancelledAt: null, payment: { status: 'Submitted' },
      OR: [
        { decidedAt: { gte, lt }, payment: { date: { lt } } },
        { decidedAt: { lt: gte }, payment: { date: { gte, lt } } },
      ],
    };
    const count = await tx.paymentRestDecision.count({ where });
    const rows = await tx.paymentRestDecision.findMany({
      where, orderBy: [{ payment: { date: 'asc' } }, { id: 'asc' }], take: CLOSE_CHECK_ITEM_LIMIT,
      select: { id: true, amount: true, payment: { select: { paymentNumber: true, date: true, party: { select: { name: true } } } } },
    });
    return {
      count,
      items: rows.map((r) => ({
        key: `PaymentRestDecision:${r.id}`, kind: 'Payment', label: `${r.payment.paymentNumber} ${r.payment.party?.name ?? ''}`.trim(),
        date: businessDayOf(r.payment.date), amount: r.amount.toFixed(2),
      })),
    };
  },
};

export const paymentRestChecks: LaneChecks = { yearClose: [], monthEnd: [restsLeft] };
