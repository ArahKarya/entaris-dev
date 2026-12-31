// Checks of lane L2 (step 12): input VAT on purchases.
import { businessDayOf } from '../../utils/businessDate';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import { findPurchaseVatDiffs } from '../purchasing/purchaseVatLedger';
import type { LaneChecks } from './types';

/** Warning: purchase Invoices and returns whose credited VAT is not what their journals hold on PPN Masukan. */
export const PURCHASE_VAT_VS_LEDGER = 'purchase-vat-vs-ledger';

const purchaseVatVsLedger: CloseCheck = {
  id: PURCHASE_VAT_VS_LEDGER,
  severity: 'warn',
  async run(tx, { gte, lt }) {
    const diffs = await findPurchaseVatDiffs(tx, { gte, lt });
    return {
      count: diffs.length,
      items: diffs.slice(0, CLOSE_CHECK_ITEM_LIMIT).map((d) => ({
        key: `${d.kind}:${d.id}`, kind: d.kind, label: d.document, date: businessDayOf(d.date), amount: d.posted.minus(d.credited).toFixed(2),
      })),
    };
  },
};

export const purchaseVatChecks: LaneChecks = { yearClose: [purchaseVatVsLedger], monthEnd: [] };
