import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { mappedAccount, type MappedAccount } from '../systemAccounts';
import { BusinessError } from '../../utils/errors';
import { postableAccountProblem } from './accountGuard';
import { SYSTEM_ACCOUNT_ROLES, type SystemAccountRole } from '../../types/systemAccounts';

type Tx = Prisma.TransactionClient;

/**
 * Posting accounts for COGS, sales returns, the production difference lines and an asset disposal. All of them come
 * from the system account mapping (read through `tx`); no account number is hardcoded, so an
 * accountant who remaps a role sees the next posting follow it. An unmapped role throws
 * ACCOUNT_MAPPING_MISSING (400) instead of falling back to another account. A mapped account that
 * is a group or inactive fails with ACCOUNT_GROUP / ACCOUNT_INACTIVE (400): these journals are
 * written without postJournal, so the check is made here rather than posting onto a group.
 */
export async function postableMappedAccount(tx: Tx, role: SystemAccountRole): Promise<MappedAccount> {
  const mapped = await mappedAccount(tx, role);
  const acc = await tx.account.findUnique({
    where: { id: mapped.id },
    select: { id: true, accountNumber: true, name: true, rootType: true, isGroup: true, isActive: true },
  });
  const problem = postableAccountProblem(acc, { label: SYSTEM_ACCOUNT_ROLES[role].label }, null);
  if (problem) throw new BusinessError(problem.message, problem.code);
  return mapped;
}

export function cogsAccountFor(tx: Tx): Promise<MappedAccount> {
  return postableMappedAccount(tx, 'COGS');
}

export function salesReturnAccount(tx: Tx): Promise<MappedAccount> {
  return postableMappedAccount(tx, 'SALES_RETURN');
}

export function productionConversionAccount(tx: Tx): Promise<MappedAccount> {
  return postableMappedAccount(tx, 'PRODUCTION_CONVERSION');
}

export function productionVarianceAccount(tx: Tx): Promise<MappedAccount> {
  return postableMappedAccount(tx, 'PRODUCTION_VARIANCE');
}

/** The one gain and loss account of an asset disposal (E8-R3): a loss is debited, a gain credited. */
export function assetDisposalGainLossAccount(tx: Tx): Promise<MappedAccount> {
  return postableMappedAccount(tx, 'ASSET_DISPOSAL_GAIN_LOSS');
}

export interface ProductionDiffSplit {
  /** CR PRODUCTION_CONVERSION: always the full conversion cost total (PSAK 14, E6-R7). */
  toConversion: number;
  /** DR PRODUCTION_VARIANCE: the cost a manual HPP or typed main price left out of the outputs. */
  toVariance: number;
  /** CR COGS: a positive rest (rounding, until E6-PR11 moves it to the rounding account). */
  toCogs: number;
  /** DR COGS: a negative rest (rounding, or a loss: outputs valued below the cost with no manual price). */
  loss: number;
}

/**
 * Splits a run's value difference (Σ output − Σ input, 2 dp) into journal lines. The conversion cost
 * total is credited in full, the variance (>= 0, the shortfall a manual valuation left) is debited to
 * PRODUCTION_VARIANCE, and what is left (diff − conversion + variance) goes to COGS: a credit when
 * positive, a debit when negative. With the costing caps in place the rest is rounding, or a loss
 * on a run without a main output.
 */
export function splitProductionDiff(diff: number, conversionCost: number, variance = 0): ProductionDiffSplit {
  const toConversion = Math.max(conversionCost, 0);
  const toVariance = Math.max(variance, 0);
  const rest = new Decimal(diff).minus(toConversion).plus(toVariance).toDecimalPlaces(2).toNumber();
  return { toConversion, toVariance, toCogs: rest > 0 ? rest : 0, loss: rest < 0 ? -rest : 0 };
}

export interface ProductionDiffAccounts {
  cogs: MappedAccount | null;
  conversion: MappedAccount | null;
  variance: MappedAccount | null;
}

/**
 * Accounts a production run's difference lines need, each only when its line is there: COGS for a
 * rest, PRODUCTION_CONVERSION for a conversion credit, PRODUCTION_VARIANCE for a variance (owner
 * decision step 6 #13: the accountant maps it; a run without a variance never needs it). A missing
 * mapping fails with a clear error, never moves the amount to another account.
 */
export async function productionDiffAccounts(tx: Tx, split: ProductionDiffSplit): Promise<ProductionDiffAccounts> {
  return {
    cogs: split.toCogs > 0 || split.loss > 0 ? await cogsAccountFor(tx) : null,
    conversion: split.toConversion > 0 ? await productionConversionAccount(tx) : null,
    variance: split.toVariance > 0 ? await productionVarianceAccount(tx) : null,
  };
}
