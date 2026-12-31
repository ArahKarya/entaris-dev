import { BusinessError } from '../../utils/errors';
import { splitStoredPayload } from '../approvalEditRequests';
import { executeDeliveryRestRequest } from '../deliveryRestRequest';
import type { ApprovalHandler } from './types';

/** Closes or reopens the open rest of the Surat Jalan `request.documentId`, in the name of who asked. */
export const approveDeliveryOrderCloseRemainder: ApprovalHandler = async (tx, request) => {
  if (!request.documentId) throw new BusinessError('Pengajuan tidak menyebut Surat Jalan-nya.');
  return executeDeliveryRestRequest(tx, request.documentId, splitStoredPayload(request.payload).body, request.requestedBy);
};
