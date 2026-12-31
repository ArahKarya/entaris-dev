// Checks of lane L1 (step 12): delivery cost and billing.
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import type { LaneChecks } from './types';

/**
 * Notes delivered up to the year end whose cost has no journal yet: their goods left the value book but not
 * the ledger, so the year's cost is too low. The transition or the Invoice posts it; amount = that cost.
 */
const costPending: CloseCheck = {
  id: 'do-cost-pending',
  severity: 'block',
  async run(tx, fy) {
    const rows = await tx.$queryRaw<Array<{ id: string; number: string; customer: string; date: Date; cost: Prisma.Decimal; count: number }>>`
      SELECT dn.id, dn.do_number AS number, p.name AS customer, MIN(m.date) AS date, -SUM(m.value_delta) AS cost, COUNT(*) OVER ()::int AS count
        FROM delivery_orders dn
        JOIN parties p ON p.id = dn.party_id
        JOIN stock_movements m ON m.reference_type = 'DeliveryOrder' AND m.reference_id = dn.id AND NOT m.is_cancelled AND m.journal_entry_id IS NULL
       WHERE dn.status = 'Submitted' AND dn.cost_posted_by IS NULL
       GROUP BY dn.id, p.name
      HAVING MIN(m.date) < ${fy.lt}
       ORDER BY MIN(m.date), dn.do_number
       LIMIT ${CLOSE_CHECK_ITEM_LIMIT}`;
    return {
      count: rows[0]?.count ?? 0,
      items: rows.map((r) => ({
        key: `DeliveryOrder:${r.id}`, kind: 'DeliveryOrder', label: `${r.number} ${r.customer}`, date: businessDayOf(r.date), amount: new Prisma.Decimal(r.cost).toFixed(2),
      })),
    };
  },
};

export const deliveryCostChecks: LaneChecks = { yearClose: [costPending], monthEnd: [] };
