// What the year-close baseline (close_check_baselines) covers today, for the prune (baselinePrune.ts, PR-11.X1)
// and the month-end check. Read-only.
//
// An item a close check does not list is not always a difference of 0: the check looks at the parties active
// in its year, at nothing before the cut-over, and at no account outside its register. So each form of key is
// measured on its own, and one that cannot be measured comes back with the reason, never as 0.
//
// An `Account:` key has no year: one row covers the account in every year that is still to be closed. It is
// measured at the end of each open year, and the year that needs the most of it decides.

import { Prisma, type FiscalYear } from '@prisma/client';
import '../closeCheckPlugins';
import { compareFixedAssetAccounts } from '../assets/fixedAssetRegisterCheck';
import { compareAdvanceAccounts } from '../employeeAdvanceCheck';
import { closeChecks, closeCheckYear, type CloseCheckItem } from '../fiscalYearClose';
import { compareGuaranteeAccounts } from '../guarantees/guaranteeRegisterCheck';
import { INVENTORY_VS_GL, inventoryCloseFacts, type InventoryCloseFacts } from '../inventory/inventoryCloseCheck';
import { INVENTORY_GL_TOLERANCE, type InventoryGlDiff } from '../inventory/inventoryGlCheck';
import { findApSubledgerDiffs, findArSubledgerDiffs, findCustomerDepositDiffs } from '../ledger/arSubledgerCheck';
import { roleAccountIds, type PartyRole } from '../ledger/partyRules';
import { loadRoleTrail } from '../ledger/roleAccountTrail';
import { compareReimbursePayableAccounts } from '../paymentRequest/reimbursePayableCheck';
import { endedBeforeCutover, linkedAccounts, type RegisterDifference } from '../registerCloseChecks';
import type { Tx } from './repairPlan';

export interface BaselineRow {
  itemKey: string;
  /** Year it was captured from; it says nothing about the years the row covers. */
  fiscalYearId: string | null;
  amount: Prisma.Decimal;
  capturedAt: Date;
  initialAmount?: Prisma.Decimal | null;
  reason?: string | null;
  approvedById?: string | null;
  memoNumber?: string | null;
}

/**
 * Why a difference is not measured:
 *   closed-year       the key belongs to a closed year;
 *   year-gone         the key names a fiscal year that does not exist;
 *   unknown-check, unknown-key   nobody knows how to read the row;
 *   role-unmapped     the finder compares nothing while the system account is not mapped;
 *   no-open-year      the item is measured at the end of each open year, and there is none;
 *   before-cutover    an open year ended before the cut-over: the register check does not look at it;
 *   not-compared      the check does not look at the account in an open year, so its difference is unknown;
 *   accounts-moved    an inventory account changed after the end of an open year: the amounts per account are
 *                     only notes, and together they still cover the item `Total`;
 *   value-book-later  the value book of an item starts after the end of an open year.
 */
export type NotMeasured =
  | 'closed-year' | 'year-gone' | 'unknown-check' | 'unknown-key' | 'role-unmapped' | 'no-open-year' | 'before-cutover' | 'not-compared'
  | 'accounts-moved' | 'value-book-later';

export type Measured =
  /** listedAtZero: the check still lists the item, with an amount of 0.00, so without a baseline row it blocks. */
  | { current: Prisma.Decimal; reason: null; listedAtZero?: true }
  | { current: null; reason: NotMeasured; listedAtZero?: undefined };

export interface YearEndAmount {
  year: FiscalYear;
  amount: Prisma.Decimal;
}

export type CurrentBaselineAmount = Measured & {
  checkId: string;
  /** The rows that cover one item together, newest first: one, or those of accounts that reclasses link. */
  rows: readonly BaselineRow[];
  /** Year the difference is measured at; null for a party, whose balance is today's. */
  year: FiscalYear | null;
  /** Of a measured `Account:` item: its difference at the end of every open year, the earliest first. `current` is one of them. */
  yearEnds?: readonly YearEndAmount[];
};

export interface BaselineScope {
  /** Only rows of these checks. */
  checkIds?: readonly string[];
  /** Only these rows; name all rows of a group. */
  itemKeys?: readonly string[];
  /** Only what this year measures: its own keys, the balances of today, and the accounts at its end. */
  yearId?: string;
}

interface CheckRows {
  checkId: string;
  rows: readonly BaselineRow[];
  years: readonly FiscalYear[];
}

const ZERO = new Prisma.Decimal(0);
const PARTY = 'Party:';
const NO_PARTY = 'Party:none:';
const ACCOUNT = 'Account:';
const TOTAL = 'Total:';

/** Checks keyed `<document>@<fiscal year id>`; they list every item, so an absent one is 0. */
const DOCUMENT_CHECKS: readonly string[] = ['ledger-balanced', 'ale-vs-journal', 'non-journal-ale-duplicate'];

const PARTY_CHECKS: Readonly<Record<string, { role: PartyRole; find: typeof findArSubledgerDiffs }>> = {
  'ar-subledger': { role: 'AR', find: findArSubledgerDiffs },
  'customer-deposit-subledger': { role: 'CUSTOMER_DEPOSIT', find: findCustomerDepositDiffs },
  'ap-subledger': { role: 'AP', find: findApSubledgerDiffs },
};

interface RegisterCheck {
  /** Every account the check compares on a day, the ones without a difference included. */
  compare: (tx: Tx, asOf: string) => Promise<readonly RegisterDifference[]>;
  /** The check adds up accounts that reclasses link. */
  linked: boolean;
}

const REGISTER_CHECKS: Readonly<Record<string, RegisterCheck>> = {
  'fixed-asset-register': { compare: compareFixedAssetAccounts, linked: false },
  'guarantee-register': { compare: compareGuaranteeAccounts, linked: true },
  'employee-advance-register': { compare: (tx, asOf) => compareAdvanceAccounts(tx, asOf), linked: true },
  'reimbursement-payable-register': { compare: compareReimbursePayableAccounts, linked: true },
};

const measured = (current: Prisma.Decimal): Measured => ({ current, reason: null });
const unmeasured = (reason: NotMeasured): Measured => ({ current: null, reason });

export const sumOf = (rows: readonly BaselineRow[]): Prisma.Decimal => rows.reduce((sum, r) => sum.plus(r.amount), ZERO);

/** Fiscal year id inside the key; null for a key without a year, or of another check. */
export function yearIdOf(checkId: string, itemKey: string): string | null {
  if (DOCUMENT_CHECKS.includes(checkId)) return itemKey.includes('@') ? itemKey.slice(itemKey.lastIndexOf('@') + 1) : null;
  const prefix = checkId in PARTY_CHECKS ? NO_PARTY : checkId === INVENTORY_VS_GL ? TOTAL : null;
  return prefix && itemKey.startsWith(prefix) ? itemKey.slice(prefix.length) : null;
}

async function itemsOf(tx: Tx, checkId: string, year: FiscalYear): Promise<CloseCheckItem[]> {
  const check = closeChecks().find((c) => c.id === checkId);
  if (!check) throw new Error(`Close check ${checkId} is not registered`);
  return (await check.run(tx, closeCheckYear(year))).items;
}

const amountOf = (item: CloseCheckItem | undefined): Prisma.Decimal => new Prisma.Decimal(item?.amount ?? 0);

function measuredItem(item: CloseCheckItem | undefined): Measured {
  const current = amountOf(item);
  return item && current.isZero() ? { current, reason: null, listedAtZero: true } : measured(current);
}

function inventoryDifference(row: Pick<InventoryGlDiff, 'difference'>): Prisma.Decimal {
  return row.difference.abs().gt(INVENTORY_GL_TOLERANCE) ? new Prisma.Decimal(row.difference.toFixed(2)) : ZERO;
}

/** The party role is mapped now; without it the finders compare nothing, or only what a former account holds. */
const roleMapped = async (tx: Tx, checkId: string): Promise<boolean> => (await roleAccountIds(tx, PARTY_CHECKS[checkId].role)).length > 0;

/** Reads what a check needs to measure the keys of its own year `year`. */
async function ownYearReader(tx: Tx, checkId: string, year: FiscalYear): Promise<(itemKey: string) => Measured> {
  if (checkId === INVENTORY_VS_GL) {
    const facts = await inventoryCloseFacts(tx, closeCheckYear(year));
    const total = facts.valueUnknownFrom.size > 0 ? unmeasured('value-book-later') : measured(inventoryDifference(facts.diffs.total));
    return () => total;
  }
  if (checkId in PARTY_CHECKS && !(await roleMapped(tx, checkId))) return () => unmeasured('role-unmapped');
  const items = await itemsOf(tx, checkId, year);
  return (itemKey) => measuredItem(items.find((i) => i.key === itemKey));
}

async function measureOwnYear(tx: Tx, { checkId, rows, years }: CheckRows): Promise<CurrentBaselineAmount[]> {
  const out: CurrentBaselineAmount[] = [];
  for (const yearId of new Set(rows.map((r) => yearIdOf(checkId, r.itemKey)))) {
    const year = years.find((y) => y.id === yearId) ?? null;
    const read = !year ? () => unmeasured('year-gone') : year.isClosed ? () => unmeasured('closed-year') : await ownYearReader(tx, checkId, year);
    const own = rows.filter((r) => yearIdOf(checkId, r.itemKey) === yearId);
    out.push(...own.map((row) => ({ checkId, rows: [row], year, ...read(row.itemKey) })));
  }
  return out;
}

/** Without a year: a party that is silent this year keeps its difference, and the check drops it. */
async function measureParties(tx: Tx, { checkId, rows }: CheckRows): Promise<CurrentBaselineAmount[]> {
  const idOf = (r: BaselineRow): string => r.itemKey.slice(PARTY.length);
  const mapped = await roleMapped(tx, checkId);
  const diffs = mapped ? await PARTY_CHECKS[checkId].find(tx, { partyIds: rows.map(idOf) }) : [];
  const amounts = new Map(diffs.map((d) => [d.partyId, new Prisma.Decimal(d.difference.toFixed(2))]));
  return rows.map((row) => ({
    checkId, rows: [row], year: null, ...(mapped ? measured(amounts.get(idOf(row)) ?? ZERO) : unmeasured('role-unmapped')),
  }));
}

function measureInventoryAccount(facts: InventoryCloseFacts, accountId: string): Measured {
  if (facts.accountsMoved) return unmeasured('accounts-moved');
  if (facts.valueUnknownFrom.has(accountId)) return unmeasured('value-book-later');
  const account = facts.diffs.accounts.find((a) => a.accountId === accountId);
  return account ? measured(inventoryDifference(account)) : unmeasured('not-compared');
}

/** What a check finds at the end of one open year for the keys that make up one item. */
interface YearReader {
  year: FiscalYear;
  read: (itemKeys: readonly string[]) => Measured;
}

/**
 * The difference rows without a year have to cover: the largest one with the sign of the baseline over the
 * open years, or the largest of all when none has that sign. The earliest year alone does not tell: a row
 * captured for a later year would look repaired. Unknown as soon as one open year is.
 */
export function overOpenYears(
  rows: readonly BaselineRow[], ends: readonly (Measured & Pick<YearReader, 'year'>)[],
): Measured & Pick<CurrentBaselineAmount, 'year' | 'yearEnds'> {
  if (ends.length === 0) return { year: null, ...unmeasured('no-open-year') };
  const yearEnds: YearEndAmount[] = [];
  for (const { year, current, reason } of ends) {
    if (reason !== null) return { year, ...unmeasured(reason) };
    yearEnds.push({ year, amount: current });
  }
  const negative = sumOf(rows).isNegative();
  const covered = yearEnds.filter(({ amount }) => !amount.isZero() && amount.isNegative() === negative);
  const { year, amount } = (covered.length > 0 ? covered : yearEnds).reduce((most, end) => (end.amount.abs().gt(most.amount.abs()) ? end : most));
  return { year, ...measured(amount), yearEnds };
}

async function openYearReaders(years: readonly FiscalYear[], readerOf: (year: FiscalYear) => Promise<YearReader['read']>): Promise<YearReader[]> {
  const out: YearReader[] = [];
  for (const year of years.filter((y) => !y.isClosed)) out.push({ year, read: await readerOf(year) });
  return out;
}

const readAll = (readers: readonly YearReader[], itemKeys: readonly string[]) => readers.map(({ year, read }) => ({ year, ...read(itemKeys) }));

async function measureInventoryAccounts(tx: Tx, { checkId, rows, years }: CheckRows): Promise<CurrentBaselineAmount[]> {
  const readers = await openYearReaders(years, async (year) => {
    const facts = await inventoryCloseFacts(tx, closeCheckYear(year));
    return ([itemKey]) => measureInventoryAccount(facts, itemKey.slice(ACCOUNT.length));
  });
  return rows.map((row) => ({ checkId, rows: [row], ...overOpenYears([row], readAll(readers, [row.itemKey])) }));
}

/** Per group of accounts that reclasses link, as the check adds them up (registerItems): the item has the key of the first. */
async function registerReader(tx: Tx, checkId: string, year: FiscalYear): Promise<YearReader['read']> {
  if (await endedBeforeCutover(tx, closeCheckYear(year))) return () => unmeasured('before-cutover');
  const items = await itemsOf(tx, checkId, year);
  const compared = new Set((await REGISTER_CHECKS[checkId].compare(tx, closeCheckYear(year).endDay)).map((r) => `${ACCOUNT}${r.accountId}`));
  return (group) => (group.some((k) => compared.has(k)) ? measured(amountOf(items.find((i) => i.key === group[0]))) : unmeasured('not-compared'));
}

async function measureRegisterAccounts(tx: Tx, { checkId, rows, years }: CheckRows): Promise<CurrentBaselineAmount[]> {
  const readers = await openYearReaders(years, (year) => registerReader(tx, checkId, year));
  // The trail holds the reclasses of every role, whichever role it is loaded for.
  const links = linkedAccounts(REGISTER_CHECKS[checkId].linked ? (await loadRoleTrail(tx, 'PROJECT_GUARANTEE')).steps : []);
  const groupOf = (itemKey: string): string[] => links.get(itemKey.slice(ACCOUNT.length))?.map((id) => `${ACCOUNT}${id}`) ?? [itemKey];

  const groups = new Map(rows.map((r) => [groupOf(r.itemKey)[0], groupOf(r.itemKey)]));
  return [...groups.values()].map((keys) => {
    const own = rows.filter((r) => keys.includes(r.itemKey));
    return { checkId, rows: own, ...overOpenYears(own, readAll(readers, keys)) };
  });
}

type Form = 'own-year' | 'party' | 'inventory-account' | 'register-account' | 'unknown-check' | 'unknown-key';

function formOf(checkId: string, itemKey: string): Form {
  const [isParty, isRegister] = [checkId in PARTY_CHECKS, checkId in REGISTER_CHECKS];
  if (!isParty && !isRegister && checkId !== INVENTORY_VS_GL && !DOCUMENT_CHECKS.includes(checkId)) return 'unknown-check';
  if (yearIdOf(checkId, itemKey) !== null) return 'own-year';
  if (isParty) return itemKey.startsWith(PARTY) ? 'party' : 'unknown-key';
  // Guarantees without a stored account are under Account:unknown: there is no ledger account to compare with.
  if (!itemKey.startsWith(ACCOUNT) || itemKey === `${ACCOUNT}unknown`) return 'unknown-key';
  if (isRegister) return 'register-account';
  return checkId === INVENTORY_VS_GL ? 'inventory-account' : 'unknown-key';
}

function measureForm(tx: Tx, form: Form, input: CheckRows): Promise<CurrentBaselineAmount[]> {
  switch (form) {
    case 'own-year': return measureOwnYear(tx, input);
    case 'party': return measureParties(tx, input);
    case 'inventory-account': return measureInventoryAccounts(tx, input);
    case 'register-account': return measureRegisterAccounts(tx, input);
    default: return Promise.resolve(input.rows.map((row) => ({ checkId: input.checkId, rows: [row], year: null, ...unmeasured(form) })));
  }
}

/** The baseline next to the difference each row covers now, measured as its close check measures it. Writes and locks nothing. */
export async function currentBaselineAmounts(tx: Tx, { checkIds, itemKeys, yearId }: BaselineScope = {}): Promise<CurrentBaselineAmount[]> {
  const stored = await tx.closeCheckBaseline.findMany({
    where: { ...(checkIds && { checkId: { in: [...checkIds] } }), ...(itemKeys && { itemKey: { in: [...itemKeys] } }) },
    orderBy: [{ checkId: 'asc' }, { capturedAt: 'desc' }, { itemKey: 'asc' }],
  });
  const years = await tx.fiscalYear.findMany({ where: yearId ? { id: yearId } : {}, orderBy: { startDate: 'asc' } });
  const ofYear = (r: BaselineRow & { checkId: string }): boolean => yearId === undefined || [null, yearId].includes(yearIdOf(r.checkId, r.itemKey));
  const out: CurrentBaselineAmount[] = [];
  for (const checkId of new Set(stored.map((r) => r.checkId))) {
    const own = stored.filter((r) => r.checkId === checkId && ofYear(r));
    for (const form of new Set(own.map((r) => formOf(checkId, r.itemKey)))) {
      out.push(...(await measureForm(tx, form, { checkId, rows: own.filter((r) => formOf(checkId, r.itemKey) === form), years })));
    }
  }
  return out;
}
