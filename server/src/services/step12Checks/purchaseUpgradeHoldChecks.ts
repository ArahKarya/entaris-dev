// Purchase Invoices the v5 upgrade held for the accountant (purchaseUpgradeHold.ts): their period cannot be closed
// until e12-purchase-upgrade-holds fills them with an approved choice.
import { businessDayOf } from '../../utils/businessDate';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import { openHoldsBetween } from '../purchaseUpgradeHold';
import type { LaneChecks } from './types';

export const PURCHASE_UPGRADE_HOLD_CHECK = 'purchase-upgrade-hold';

const undecided: CloseCheck = {
  id: PURCHASE_UPGRADE_HOLD_CHECK,
  severity: 'block',
  async run(tx, { gte, lt }) {
    const holds = await openHoldsBetween(tx, { gte, lt });
    return {
      count: holds.length,
      items: holds.slice(0, CLOSE_CHECK_ITEM_LIMIT).map((h) => ({
        key: `PurchaseInvoice:${h.invoiceId}:${h.source}`, kind: 'PurchaseInvoice', label: `${h.invoiceNumber} (${h.source})`, date: businessDayOf(h.date),
      })),
    };
  },
};

export const purchaseUpgradeHoldChecks: LaneChecks = { yearClose: [undecided], monthEnd: [] };
