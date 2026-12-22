import Decimal from 'decimal.js';
import type { FixedAsset, Prisma } from '@prisma/client';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { assetRegisterAsOf, type AcquisitionSource } from '../../services/assets/assetRegisterAsOf';
import { leaf, postReportJournal, type ReportAccount, type ReportWorld } from './reportFixture';

type Tx = Prisma.TransactionClient;

// The asset part (PR-10.A0) of the register fixture of PR-10.F1 (plan step 10 §2.8). The section
// "register vs GL" is that file's, plus the assets finder; where the two branches meet, keep one copy.

// ---- fixed assets with their journals, row by row ----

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
  const last = await tx.depreciationEntry.aggregate({ where: { fixedAssetId: asset.id }, _max: { seq: true } });
  const entry = await tx.depreciationEntry.create({
    data: { fixedAssetId: asset.id, seq: (last._max.seq ?? 0) + 1, periodDate: new Date(`${input.period}-01T00:00:00.000Z`), amount, isPosted: true, journalEntryId: journal.id },
  });
  await tx.fixedAsset.update({
    where: { id: asset.id },
    data: { accumulatedDepreciation: { increment: amount }, bookValue: { decrement: amount } },
  });
  return { entryId: entry.id, journalId: journal.id };
}

/**
 * Ledger against register on every account the asset register uses or a role maps to it.
 * findFixedAssetRegisterDiffs (10.A9) takes its place.
 */
async function assetRegisterDiffs(db: Tx, { asOf }: { asOf: string }): Promise<RegisterDiff[]> {
  const register = new Map((await assetRegisterAsOf(db, asOf)).accounts.map((r) => [r.accountId, r.register]));
  const accounts = await db.account.findMany({
    where: { OR: [
      { id: { in: [...register.keys()] } },
      { systemAccountMappings: { some: { role: { in: ['FIXED_ASSET', 'ACCUM_DEPRECIATION'] } } } },
    ] },
    select: { id: true, accountNumber: true, name: true },
    orderBy: { accountNumber: 'asc' },
  });
  const gl = await accountBalancesAsOf(db, asOf, { accountIds: accounts.map((a) => a.id) });
  return accounts.map(({ id, accountNumber, name }) => {
    const held = new Decimal(gl.get(id)?.balance.toString() ?? 0);
    const registered = new Decimal(register.get(id)?.toString() ?? 0);
    return { accountId: id, accountNumber, name, gl: held, register: registered, difference: held.sub(registered) };
  });
}

// ---- register vs GL ----

/** One account of a register check, the shape every finder returns (plan step 10 §2.8). */
export interface RegisterDiff {
  accountId: string;
  accountNumber: string;
  name: string;
  gl: Decimal.Value;
  register: Decimal.Value;
  difference: Decimal.Value;
  note?: string;
}

export type RegisterName = 'assets' | 'guarantees' | 'advances';
type RegisterFinder = (db: Tx, opts: { asOf: string }) => Promise<readonly RegisterDiff[]>;

/** The finder of each register, added by the change that builds it (assets, guarantees, advances). */
const REGISTER_FINDERS: Partial<Record<RegisterName, RegisterFinder>> = {
  assets: assetRegisterDiffs,
};

/** Difference per account of the named registers as of a day, zero differences left out. */
export type RegisterSnapshot = ReadonlyMap<string, Decimal>;

/** Reads the register differences; take one before the fixture posts and pass it to assertRegistersMatchGl. */
export async function registerDifferences(db: Tx, asOf: string, registers: readonly RegisterName[]): Promise<RegisterSnapshot> {
  const out = new Map<string, Decimal>();
  for (const name of registers) {
    const finder = REGISTER_FINDERS[name];
    if (!finder) throw new Error(`register fixture: no finder for "${name}" on this branch`);
    for (const row of await finder(db, { asOf })) {
      const difference = new Decimal(row.difference.toString());
      if (!difference.isZero()) out.set(`${name}:${row.accountId}`, difference);
    }
  }
  return out;
}

/**
 * The registers equal the general ledger as of business day `asOf`, apart from differences the
 * database already had in `before` (registerDifferences for the same day and registers): a shared
 * database may hold old differences, a fixture must not add or change one.
 */
export async function assertRegistersMatchGl(
  db: Tx,
  asOf: string,
  scope: { registers: readonly RegisterName[]; before?: RegisterSnapshot },
): Promise<void> {
  const before: RegisterSnapshot = scope.before ?? new Map();
  const after = await registerDifferences(db, asOf, scope.registers);
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .map((key) => ({ key, was: before.get(key) ?? new Decimal(0), is: after.get(key) ?? new Decimal(0) }))
    .filter((c) => !c.was.eq(c.is));
  if (changed.length > 0) {
    throw new Error(`registers differ from the GL on ${asOf}: ${changed.map((c) => `${c.key} ${c.was.toFixed(2)} -> ${c.is.toFixed(2)}`).join('; ')}`);
  }
}
