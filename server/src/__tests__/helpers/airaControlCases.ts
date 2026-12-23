/**
 * The 24 control tools of an agent (plan step 13 §2.2) with a target of their own for each call: the
 * arguments a call needs to go through, whoever sends it. Used with the lock options off, when an
 * agent on level Langsung runs all of them, and on, when only a person's own session does.
 */
import type { Person } from './mcpHarness';
import type { PaymentFlowWorld } from './paymentFlowFixture';
import { piServiceLine } from './purchaseFlowFixture';
import type { Tx } from './routeHarness';
import { queueApproval } from '../../services/approvalGate';

export interface ControlWorld {
  tx: Tx;
  w: PaymentFlowWorld;
  /** Who decides: also the supervisor of the requests below. */
  admin: Person;
  requester: Person;
  vehicleId: string;
  requestTypeId: string;
}

type Args = Record<string, unknown>;
type Case = (c: ControlWorld) => Promise<Args>;

let seq = 0;
const code = () => `C1A-${Date.now().toString(36)}-${++seq}`;
const REASON = 'IT-13C1a uji kendali';

export async function createControlWorld(tx: Tx, w: PaymentFlowWorld, admin: Person, requester: Person): Promise<ControlWorld> {
  const category = await tx.gaAssetCategory.create({ data: { code: code(), name: 'IT-13C1a kendaraan' } });
  const branch = await tx.gaBranch.create({ data: { code: code(), name: 'IT-13C1a cabang' } });
  const vehicle = await tx.gaAsset.create({ data: { code: code(), name: 'IT-13C1a mobil', categoryId: category.id, branchId: branch.id } });
  const type = await tx.paymentRequestType.create({ data: { code: code(), name: 'IT-13C1a lain', kind: 'OTHER' } });
  // Closing the fixture year asks for every earlier year to be closed, and for the profit accounts.
  await tx.fiscalYear.updateMany({ where: { id: { not: w.fyId } }, data: { isClosed: true } });
  for (const role of ['CURRENT_PROFIT', 'RETAINED_EARNINGS']) {
    const account = await tx.account.create({ data: { name: `IT-13C1a ${role}`, accountNumber: code(), accountType: 'EQUITY', rootType: 'EQUITY' } });
    await tx.systemAccountMapping.deleteMany({ where: { role } });
    await tx.systemAccountMapping.create({ data: { role, accountId: account.id } });
  }
  return { tx, w, admin, requester, vehicleId: vehicle.id, requestTypeId: type.id };
}

const approval = async ({ tx, w, requester }: ControlWorld): Promise<Args> => {
  const { id } = await queueApproval(tx, { documentType: 'PurchaseInvoice', payload: { partyId: w.supplierA.id }, amount: 1, requestedBy: requester.userId });
  return { id, notes: REASON };
};
/** Approving one makes the document, so its payload is a whole invoice. */
const wholeInvoice = async ({ tx, w, requester }: ControlWorld): Promise<Args> => {
  const items = [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13C1a jasa', rate: 100, timbanganDiterima: 1 })];
  const { id } = await queueApproval(tx, { documentType: 'PurchaseInvoice', payload: { date: `${w.year}-02-10`, partyId: w.supplierA.id, items }, amount: 100, requestedBy: requester.userId });
  return { id, notes: REASON };
};
const paymentRequest = (over: Args) => async ({ tx, w, admin, requester, requestTypeId }: ControlWorld): Promise<Args> => {
  const { id } = await tx.paymentRequest.create({
    data: {
      number: code(), requesterId: requester.userId, typeId: requestTypeId, payeeName: 'IT-13C1a', purpose: 'IT-13C1a', totalAmount: 100, supervisorId: admin.userId,
      settlementSupervisorId: admin.userId, ...over, lines: { create: [{ description: 'IT-13C1a', amount: 100, expenseAccountId: w.accounts.expense.id }] },
    },
  });
  return { id };
};
const payreq = paymentRequest({ status: 'SUBMITTED' });
const settlement = paymentRequest({ status: 'PAID', settlementStatus: 'SUBMITTED' });
const materialRequest: Case = async ({ tx, requester }) => {
  const { id } = await tx.gaMaterialRequest.create({ data: { code: code(), status: 'SUBMITTED', requestedById: requester.userId } });
  return { id };
};
const serviceRequest: Case = async ({ tx, requester, vehicleId }) => {
  const { id } = await tx.gaVehicleServiceRequest.create({ data: { assetId: vehicleId, requestedById: requester.userId, jenisService: 'OLI', deskripsi: 'IT-13C1a' } });
  return { id };
};
const taxRequest: Case = async ({ tx, w, requester, vehicleId }) => {
  const { id } = await tx.gaVehicleTaxRequest.create({
    data: { assetId: vehicleId, requestedById: requester.userId, type: 'KIR', periodYear: w.year, dueDate: new Date(`${w.year}-06-01`) },
  });
  return { id };
};
const rule: Case = async ({ tx, admin }) => {
  const { id } = await tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 5, requiredRole: admin.role, isActive: false } });
  return { id };
};
const year = (isClosed: boolean): Case => async ({ tx, w }) => {
  await tx.fiscalYear.update({ where: { id: w.fyId }, data: { isClosed } });
  return { id: w.fyId };
};
const withReason = (make: Case): Case => async (c) => ({ ...(await make(c)), reason: REASON });

export const DECIDING_CASES: Readonly<Record<string, Case>> = {
  appr_approve: wholeInvoice,
  appr_reject: approval,
  appr_request_revision: approval,
  payreq_approve: payreq,
  payreq_reject: withReason(payreq),
  payreq_return: withReason(payreq),
  payreq_settlement_approve: settlement,
  payreq_settlement_return: withReason(settlement),
  gmr_approve: materialRequest,
  gmr_reject: withReason(materialRequest),
  ga_veh_approve_service: serviceRequest,
  ga_veh_reject_service: withReason(serviceRequest),
  ga_veh_approve_tax_request: taxRequest,
  ga_veh_reject_tax_request: withReason(taxRequest),
};

export const BOOKS_CONTROL_CASES: Readonly<Record<string, Case>> = {
  appr_rule_create: async ({ admin }) => ({ documentType: 'PurchaseOrder', minAmount: 5, requiredRole: admin.role }),
  appr_rule_update: async (c) => ({ ...(await rule(c)), minAmount: 6 }),
  appr_rule_delete: rule,
  fy_close: year(false),
  fy_reopen: withReason(year(true)),
  period_lock_set: async () => ({ lockDate: '2001-01-31', reason: REASON }),
  sysacct_update: async ({ w }) => ({ mappings: [{ role: 'ROUNDING_ACCOUNT', accountId: w.accounts.rounding.id }] }),
  sysacct_sweep: async () => ({ role: 'CUSTOMER_DEPOSIT', reason: REASON }),
  coa_set_balance: async ({ tx }) => {
    const { id } = await tx.account.create({ data: { name: 'IT-13C1a deposito', accountNumber: code(), accountType: 'ASSET', rootType: 'ASSET' } });
    return { id, balance: 7_000 };
  },
  set_company_update: async () => ({ companyName: 'IT-13C1a' }),
};

/** The opening deposit a payment records with isOpeningBalance: a control only with that argument. */
export const openingPayment = ({ w }: ControlWorld, isOpeningBalance: unknown = true): Args => ({
  date: `${w.year}-01-01`, partyId: w.customerB.id, paymentType: 'CustomerDeposit', accountId: w.accounts.cash.id, amount: 1_000, isOpeningBalance,
});
