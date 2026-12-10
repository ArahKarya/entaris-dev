/**
 * Supplier credit (kredit Supplier, E5-R15 / plan step 7 §2.8): the part of a purchase return the
 * invoice outstanding cannot absorb, held as a VendorDeposit Payment on the role account
 * VENDOR_DEPOSIT. A thin wrapper over the two-sided credit helper (services/depositCredit.ts, plan
 * step 8 §2.4), kept so the purchase return submit (PR-7.12a2) and cancel (PR-7.12b) stay as they are.
 */
import type Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import type { CancelTrail } from '../utils/cancelClaim';
import { createDepositCreditInTx, releaseDepositCreditInTx, type DepositCredit } from './depositCredit';

export {
  VENDOR_CREDIT_AMOUNT, VENDOR_CREDIT_NOT_CREDIT, VENDOR_CREDIT_RELEASED, VENDOR_CREDIT_APPLIED, VENDOR_CREDIT_REFUNDED,
} from './depositCredit';

type Tx = Prisma.TransactionClient;

export interface CreateVendorCreditInput {
  partyId: string;
  amount: Decimal.Value;
  date: Date;
  fiscalYearId: string;
  /** Number of the document the credit comes from (e.g. RB-202612-0001); stored as referenceNo. */
  referenceNo: string;
  notes: string;
  userId: string;
  /** PAY number taken by the caller before its journal locks account rows; default: taken here. */
  paymentNumber?: string;
}

export type VendorCredit = DepositCredit;

/** createDepositCreditInTx for a purchase return's Supplier credit. */
export async function createVendorCreditInTx(tx: Tx, input: CreateVendorCreditInput): Promise<VendorCredit> {
  return createDepositCreditInTx(tx, { ...input, side: 'VENDOR', source: { kind: 'PurchaseReturn' } });
}

/** releaseDepositCreditInTx for a purchase return's Supplier credit (refused when applied or refunded). */
export async function releaseVendorCreditInTx(tx: Tx, paymentId: string, trail?: CancelTrail): Promise<VendorCredit> {
  return releaseDepositCreditInTx(tx, paymentId, { side: 'VENDOR', trail });
}
