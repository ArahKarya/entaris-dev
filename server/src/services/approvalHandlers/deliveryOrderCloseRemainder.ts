import { pendingLane } from '../step12Pending';
import type { ApprovalHandler } from './types';

/** Closes the open rest of the Surat Jalan `request.documentId` (services/deliveryClose.ts). Lane L6. */
export const approveDeliveryOrderCloseRemainder: ApprovalHandler = async () => pendingLane('approveDeliveryOrderCloseRemainder', 'L6');
