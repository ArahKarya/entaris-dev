// Document types with a handler file of their own; approvalDecision.executeApprovedDocument calls them.
import { approveDeliveryOrderCloseRemainder } from './deliveryOrderCloseRemainder';
import { approveStockOpname } from './stockOpname';
import type { ApprovalHandler } from './types';

export const APPROVAL_HANDLERS: Readonly<Partial<Record<string, ApprovalHandler>>> = {
  DeliveryOrderCloseRemainder: approveDeliveryOrderCloseRemainder,
  StockOpname: approveStockOpname,
};
