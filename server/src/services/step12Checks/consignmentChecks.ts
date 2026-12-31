// Checks of lane L9 (step 12): consigned goods.
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import type { LaneChecks } from './types';

export const CONSIGNMENT_FEE_UNBILLED = 'consignment-fee-unbilled';

const costOf = (lines: readonly { debit: Prisma.Decimal }[]): string => lines.reduce((sum, l) => sum.plus(l.debit), new Prisma.Decimal(0)).toFixed(2);

/** Made by a run for the Customer: an item of a Customer is the output of runs for that Customer only. */
const PROCESSED: Prisma.DeliveryOrderItemWhereInput = {
  inventoryItem: {
    consignmentOwnerId: { not: null },
    productionLines: { some: { lineType: { not: 'Input' }, productionRun: { isCancelled: false, consignmentOwnerId: { not: null } } } },
  },
};

/**
 * Return notes of the month with goods we processed that no Invoice names: the processing fee is probably not
 * billed. Processed = made by a run, or with a cost; a run without own materials and conversion cost has none,
 * and by-products never do. Raw goods given back carry no fee. Amount = the cost, 0 without a journal.
 */
const feeUnbilled: CloseCheck = {
  id: CONSIGNMENT_FEE_UNBILLED,
  severity: 'warn',
  async run(tx, { gte, lt }) {
    const where: Prisma.DeliveryOrderWhereInput = {
      noteType: 'CONSIGNMENT_RETURN', status: 'Submitted',
      OR: [{ cogsJournalId: { not: null } }, { items: { some: PROCESSED } }],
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
