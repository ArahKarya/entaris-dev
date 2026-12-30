import { pendingLane } from '../step12Pending';
import type { ApprovalHandler } from './types';

/** Posts the count in `request.payload`. Lane L4. */
export const approveStockOpname: ApprovalHandler = async () => pendingLane('approveStockOpname', 'L4');
