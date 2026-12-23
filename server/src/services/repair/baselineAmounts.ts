// What the year-close baseline (close_check_baselines) covers today, for the prune (baselinePrune.ts, PR-11.X1)
// and the month-end check. Read-only.
//
// An item a close check does not list is not always a difference of 0: the check looks at the parties active
// in its year, at nothing before the cut-over, and at no account outside its register. So each form of key is
// measured on its own, and one that cannot be measured comes back with the reason, never as 0.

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
import { endedBeforeCutover, linkedAccounts, type RegisterDifference } from '../registerCloseChecks';
import type { Tx } from './repairPlan';

export interface BaselineRow {
  itemKey: string;
  /** Year it was captured from; it says nothing about the years the row covers. */
  fiscalYearId: string | null;
  amount: Prisma.Decimal;
  capturedAt: Date;
}

/**
 * Why a difference is not measured:
 *   closed-year       the key belongs to a closed year;
 *   year-gone         the key names a fiscal year that does not exist;
 *   unknown-check, unknown-key   nobody knows how to read the row;
 *   role-unmapped     the finder compares nothing while the system account is not mapped;
 *   no-open-year      the item is measured at the end of the earliest open year, and there is none;
 *   before-cutover    that year ended before the cut-over: the register check does not look at it;
 *   not-compared      the check does not look at the account now, so its difference is unknown;
 *   accounts-moved    an inventory account changed after that year end: the amounts per account are only
 *                     notes, and together they still cover the item `Total`;
 *   value-book-later  the value book of an item starts after that year end.
 */
export type NotMeasured =
  | 'closed-year' | 'year-gone' | 'unknown-check' | 'unknown-key' | 'role-unmapped' | 'no-open-year' | 'before-cutover' | 'not-compared'
  | 'accounts-moved' | 'value-book-later';

export type Measured = { current: Prisma.Decimal; reason: null } | { current: null; reason: NotMeasured };

export type CurrentBaselineAmount = Measured & {
  checkId: string;
  /** The rows that cover one item together, newest first: one, or those of accounts that reclasses link. */
  rows: readonly BaselineRow[];
  /** Year the difference is measured at; null for a party, whose balance is today's. */
  year: FiscalYear | null;
};

export interface BaselineScope {
  /** Only rows of these checks. */
  checkIds?: readonly string[];
  /** Only these rows; name all rows of a group. */
  itemKeys?: readonly string[];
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
};

const measured = (current: Prisma.Decimal): Measured => ({ current, reason: null });
const unmeasured = (reason: NotMeasured): Measured => ({ current: null, reason });

const earliestOpen = (years: readonly FiscalYear[]): FiscalYear | null => years.find((y) => !y.isClosed) ?? null;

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
  return (itemKey) => measured(amountOf(items.find((i) => i.key === itemKey)));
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

async function measureInventoryAccounts(tx: Tx, { checkId, rows, years }: CheckRows): Promise<CurrentBaselineAmount[]> {
  const year = earliestOpen(years);
  const facts = year ? await inventoryCloseFacts(tx, closeCheckYear(year)) : null;
  return rows.map((row) => ({
    checkId, rows: [row], year, ...(facts ? measureInventoryAccount(facts, row.itemKey.slice(ACCOUNT.length)) : unmeasured('no-open-year')),
  }));
}

/** Per group of accounts that reclasses link, as the check adds them up (registerItems). */
async function measureRegisterAccounts(tx: Tx, { checkId, rows, years }: CheckRows): Promise<CurrentBaselineAmount[]> {
  const year = earliestOpen(years);
  const reason = !year ? 'no-open-year' : (await endedBeforeCutover(tx, closeCheckYear(year))) ? 'before-cutover' : null;
  if (!year || reason) return rows.map((row) => ({ checkId, rows: [row], year, ...unmeasured(reason ?? 'no-open-year') }));

  const items = await itemsOf(tx, checkId, year);
  const { compare, linked } = REGISTER_CHECKS[checkId];
  const compared = new Set((await compare(tx, closeCheckYear(year).endDay)).map((r) => `${ACCOUNT}${r.accountId}`));
  // The trail holds the reclasses of every role, whichever role it is loaded for.
  const links = linkedAccounts(linked ? (await loadRoleTrail(tx, 'PROJECT_GUARANTEE')).steps : []);
  const groupOf = (itemKey: string): string[] => links.get(itemKey.slice(ACCOUNT.length))?.map((id) => `${ACCOUNT}${id}`) ?? [itemKey];

  const groups = new Map(rows.map((r) => [groupOf(r.itemKey)[0], groupOf(r.itemKey)]));
  return [...groups].map(([first, keys]) => ({
    checkId, rows: rows.filter((r) => keys.includes(r.itemKey)), year,
    ...(keys.some((k) => compared.has(k)) ? measured(amountOf(items.find((i) => i.key === first))) : unmeasured('not-compared')),
  }));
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
export async function currentBaselineAmounts(tx: Tx, { checkIds, itemKeys }: BaselineScope = {}): Promise<CurrentBaselineAmount[]> {
  const stored = await tx.closeCheckBaseline.findMany({
    where: { ...(checkIds && { checkId: { in: [...checkIds] } }), ...(itemKeys && { itemKey: { in: [...itemKeys] } }) },
    orderBy: [{ checkId: 'asc' }, { capturedAt: 'desc' }, { itemKey: 'asc' }],
  });
  const years = await tx.fiscalYear.findMany({ orderBy: { startDate: 'asc' } });
  const out: CurrentBaselineAmount[] = [];
  for (const checkId of new Set(stored.map((r) => r.checkId))) {
    const own = stored.filter((r) => r.checkId === checkId);
    for (const form of new Set(own.map((r) => formOf(checkId, r.itemKey)))) {
      out.push(...(await measureForm(tx, form, { checkId, rows: own.filter((r) => formOf(checkId, r.itemKey) === form), years })));
    }
  }
  return out;
}
