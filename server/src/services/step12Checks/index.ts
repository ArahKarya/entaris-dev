// The year-close and month-end checks of step 12, one file per lane.
import { assetDepreciationChecks } from './assetDepreciationChecks';
import { assetVatChecks } from './assetVatChecks';
import { consignmentChecks } from './consignmentChecks';
import { deliveryAccrualChecks } from './deliveryAccrualChecks';
import { deliveryCostChecks } from './deliveryCostChecks';
import { paymentRestChecks } from './paymentRestChecks';
import { purchaseUpgradeHoldChecks } from './purchaseUpgradeHoldChecks';
import { purchaseVatChecks } from './purchaseVatChecks';
import { salesVatChecks } from './salesVatChecks';
import { stockCountChecks } from './stockCountChecks';
import { taxReportChecks } from './taxReportChecks';
import { yearCorrectionChecks } from './yearCorrectionChecks';
import type { LaneChecks } from './types';

const LANES: readonly LaneChecks[] = [
  deliveryCostChecks,
  purchaseVatChecks,
  yearCorrectionChecks,
  stockCountChecks,
  assetDepreciationChecks,
  deliveryAccrualChecks,
  salesVatChecks,
  assetVatChecks,
  consignmentChecks,
  paymentRestChecks,
  taxReportChecks,
  purchaseUpgradeHoldChecks,
];

export const STEP12_CLOSE_CHECKS = LANES.flatMap((l) => l.yearClose);
export const STEP12_MONTH_CHECKS = LANES.flatMap((l) => l.monthEnd);
