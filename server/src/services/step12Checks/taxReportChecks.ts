// Checks of lane L12 (step 12): the tax report against the ledger (design-vat section 10).
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck } from '../fiscalYearCloseTypes';
import { monthEnd } from '../accrual/accrualMonths';
import { vatLedgerDifferences } from '../vat/vatReport';
import type { LaneChecks } from './types';

/** Warning: a month whose PPN from the documents, with the manual journals, is not what 2.2.1 or 1.5.3 holds. */
export const VAT_REPORT_VS_LEDGER = 'vat-report-vs-ledger';

const vatReportVsLedger: CloseCheck = {
  id: VAT_REPORT_VS_LEDGER,
  severity: 'warn',
  async run(tx, { startDay, endDay, gte, lt }) {
    const diffs = await vatLedgerDifferences(tx, { startDay, range: { gte, lt } });
    return {
      count: diffs.length,
      items: diffs.slice(0, CLOSE_CHECK_ITEM_LIMIT).map((d) => {
        const last = monthEnd(d.month);
        return { key: `${d.month}:${d.side}`, kind: 'Account', label: d.accounts.join(', '), date: last < endDay ? last : endDay, amount: d.difference.toFixed(2) };
      }),
    };
  },
};

export const taxReportChecks: LaneChecks = { yearClose: [vatReportVsLedger], monthEnd: [] };
