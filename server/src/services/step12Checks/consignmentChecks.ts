// Checks of lane L9 (step 12): consigned goods.
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import type { LaneChecks } from './types';

export const CONSIGNMENT_FEE_UNBILLED = 'consignment-fee-unbilled';

const costOf = (lines: readonly { debit: Prisma.Decimal }[]): string => lines.reduce((sum, l) => sum.plus(l.debit), new Prisma.Decimal(0)).toFixed(2);

/**
 * Return notes of the month whose goods we processed (their cost has a journal) that no Invoice names: the
 * processing fee is probably not billed. Raw goods given back have no cost and no fee. Amount = the cost.
 */
const feeUnbilled: CloseCheck = {
  id: CONSIGNMENT_FEE_UNBILLED,
  severity: 'warn',
  async run(tx, { gte, lt }) {
    const where: Prisma.DeliveryOrderWhereInput = {
      noteType: 'CONSIGNMENT_RETURN', status: 'Submitted', cogsJournalId: { not: null },
      date: { gte, lt },
      consignmentFeeInvoices: { none: { status: { notIn: ['Draft', 'Cancelled'] } } },
    };
    const count = await tx.deliveryOrder.count({ where });
    const notes = await tx.deliveryOrder.findMany({
      where, orderBy: [{ date: 'asc' }, { doNumber: 'asc' }], take: CLOSE_CHECK_ITEM_LIMIT,
      select: { id: true, doNumber: true, date: true, customer: { select: { name: true } }, cogsJournal: { select: { items: { select: { debit: true } } } } },
    });
    return {
      count,
      items: notes.map((n) => ({
        key: `DeliveryOrder:${n.id}`, kind: 'DeliveryOrder', label: `${n.doNumber} ${n.customer.name}`, date: businessDayOf(n.date), amount: costOf(n.cogsJournal?.items ?? []),
      })),
    };
  },
};

export const consignmentChecks: LaneChecks = { yearClose: [], monthEnd: [feeUnbilled] };
