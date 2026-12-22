import Decimal from 'decimal.js';
import type { FixedAsset, Prisma } from '@prisma/client';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { assetRegisterAsOf, type AcquisitionSource } from '../../services/assets/assetRegisterAsOf';
import { leaf, postReportJournal, type ReportAccount, type ReportWorld } from './reportFixture';

type Tx = Prisma.TransactionClient;

/**
 * Register fixture (plan step 10 §2.8): documents that keep a register next to the ledger, and
 * assertRegistersMatchGl, which compares the two. Each register adds its own part: a reader in
 * REGISTER_PARTS and its fixture functions below. This file holds the fixed-asset part (PR-10.A0).
 */

/** Register amount per account as of a business day, signed like the account's ledger balance. */
type RegisterPart = (db: Tx, asOf: string) => Promise<Map<string, Decimal>>;

const fixedAssetPart: RegisterPart = async (db, asOf) =>
  new Map((await assetRegisterAsOf(db, asOf)).accounts.map((r) => [r.accountId, new Decimal(r.register.toString())]));

const REGISTER_PARTS: readonly RegisterPart[] = [fixedAssetPart];

export interface RegisterScope {
  /** Accounts to compare: the fixture's own register accounts. */
  accountIds: readonly string[];
  /** registerDifferences before the fixture posted, for accounts that already held something. Default 0. */
  before?: ReadonlyMap<string, Decimal>;
}

/** Ledger balance minus register, per account of `accountIds`, at the end of business day `asOf`. */
export async function registerDifferences(db: Tx, asOf: string, accountIds: readonly string[]): Promise<Map<string, Decimal>> {
  const gl = await accountBalancesAsOf(db, asOf, { accountIds });
  const parts: Array<Map<string, Decimal>> = [];
  for (const part of REGISTER_PARTS) parts.push(await part(db, asOf));
  return new Map(accountIds.map((id) => {
    const register = parts.reduce((s, p) => s.add(p.get(id) ?? 0), new Decimal(0));
    return [id, new Decimal(gl.get(id)?.balance.toString() ?? 0).sub(register)];
  }));
}

/**
 * Registers match the ledger as of business day `asOf`: on every account in scope the difference is what
 * it was before the fixture (0 for the fixture's own accounts), to the cent.
 */
export async function assertRegistersMatchGl(db: Tx, asOf: string, scope: RegisterScope): Promise<void> {
  if (scope.accountIds.length === 0) throw new Error('assertRegistersMatchGl: no accounts in scope');
  for (const [id, difference] of await registerDifferences(db, asOf, scope.accountIds)) {
    const before = scope.before?.get(id) ?? new Decimal(0);
    if (difference.eq(before)) continue;
    const account = await db.account.findUnique({ where: { id }, select: { accountNumber: true } });
    throw new Error(`register ${asOf} account ${account?.accountNumber ?? id}: ledger minus register is ${difference.toFixed(2)}, expected ${before.toFixed(2)}`);
  }
}

// ── Fixed assets ───────────────────────────────────────────────────────────

export interface AssetAccounts {
  asset: ReportAccount;
  accum: ReportAccount;
  expense: ReportAccount;
}

/** Leaves for one asset category, mapped to FIXED_ASSET, ACCUM_DEPRECIATION and DEPRECIATION_EXPENSE. */
export async function createAssetAccounts(tx: Tx): Promise<AssetAccounts> {
  const accounts = {
    asset: await leaf(tx, 'ASET', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
    accum: await leaf(tx, 'AKUM-ASET', 'ASSET', 'NON_CURRENT_ASSET', 'INVESTING'),
    expense: await leaf(tx, 'BEBAN-SUSUT', 'EXPENSE', 'OPERATING_EXPENSE', 'OPERATING'),
  };
  await tx.systemAccountMapping.createMany({ data: [
    { role: 'FIXED_ASSET', accountId: accounts.asset.id, sortOrder: 900 },
    { role: 'ACCUM_DEPRECIATION', accountId: accounts.accum.id, sortOrder: 900 },
    { role: 'DEPRECIATION_EXPENSE', accountId: accounts.expense.id, sortOrder: 900 },
  ] });
  return accounts;
}

export const assetScope = (a: AssetAccounts): RegisterScope => ({ accountIds: [a.asset.id, a.accum.id] });

export interface AssetInput {
  /** Business day, 'YYYY-MM-DD'. */
  acquired: string;
  cost: Decimal.Value;
  /** Left out: the column default (LEGACY). */
  source?: AcquisitionSource;
  journalId?: string;
  opening?: { asOf: string; accumulated: Decimal.Value };
}

let assetSeq = 0;

/** An asset row without a schedule; the caller posts the journals that carry it. */
export function createAsset(tx: Tx, w: ReportWorld, accounts: AssetAccounts, input: AssetInput): Promise<FixedAsset> {
  const accumulated = new Decimal(input.opening?.accumulated ?? 0);
  assetSeq += 1;
  return tx.fixedAsset.create({
    data: {
      assetNumber: `IT-REG-${Date.now().toString(36)}-${assetSeq}`,
      name: `IT-REG aset ${assetSeq}`,
      category: 'Mesin',
      acquisitionDate: new Date(`${input.acquired}T00:00:00.000Z`),
      acquisitionCost: new Decimal(input.cost).toFixed(2),
      usefulLifeMonths: 60,
      accumulatedDepreciation: accumulated.toFixed(2),
      bookValue: new Decimal(input.cost).sub(accumulated).toFixed(2),
      acquisitionSource: input.source,
      acquisitionJournalEntryId: input.journalId,
      openingAccumulated: accumulated.toFixed(2),
      openingAsOf: input.opening ? new Date(`${input.opening.asOf}T00:00:00.000Z`) : null,
      assetAccountId: accounts.asset.id,
      depreciationAccountId: accounts.expense.id,
      accumulatedDepAccountId: accounts.accum.id,
      fiscalYearId: w.fy.id,
      createdBy: w.userId,
    },
  });
}

/** An asset bought on `acquired` with its own journal (Dr asset / Cr capital) dated `journalDay`. */
export async function buyAsset(
  tx: Tx, w: ReportWorld, accounts: AssetAccounts, input: { acquired: string; cost: Decimal.Value; journalDay?: string },
): Promise<FixedAsset> {
  const { journal } = await postReportJournal(tx, w, {
    at: input.journalDay ?? input.acquired,
    lines: [{ accountId: accounts.asset.id, debit: input.cost }, { accountId: w.accounts.capital.id, credit: input.cost }],
  });
  return createAsset(tx, w, accounts, { acquired: input.acquired, cost: input.cost, source: 'NEW_JOURNAL', journalId: journal.id });
}

/**
 * One posted depreciation entry of month `period` ('YYYY-MM'): the journal on `journalDay` (default the
 * 1st of the month), the entry pointing at it, and the asset's stored figures moved.
 */
export async function depreciate(
  tx: Tx, w: ReportWorld, asset: FixedAsset, input: { period: string; amount: Decimal.Value; journalDay?: string },
): Promise<{ entryId: string; journalId: string }> {
  const amount = new Decimal(input.amount).toFixed(2);
  const { journal } = await postReportJournal(tx, w, {
    at: input.journalDay ?? `${input.period}-01`,
    lines: [{ accountId: asset.depreciationAccountId, debit: amount }, { accountId: asset.accumulatedDepAccountId, credit: amount }],
    sourceType: 'DEPRECIATION',
    narration: `IT-REG susut ${input.period}`,
  });
  const entry = await tx.depreciationEntry.create({
    data: { fixedAssetId: asset.id, periodDate: new Date(`${input.period}-01T00:00:00.000Z`), amount, isPosted: true, journalEntryId: journal.id },
  });
  await tx.fixedAsset.update({
    where: { id: asset.id },
    data: { accumulatedDepreciation: { increment: amount }, bookValue: { decrement: amount } },
  });
  return { entryId: entry.id, journalId: journal.id };
}
