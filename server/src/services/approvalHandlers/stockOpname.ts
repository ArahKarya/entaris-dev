import { postApprovedOpname } from '../inventory/opnameApproval';
import type { ApprovalHandler } from './types';

/** Posts the count in `request.payload`, or the draft version it names. */
export const approveStockOpname: ApprovalHandler = (tx, request) => postApprovedOpname(tx, request);
