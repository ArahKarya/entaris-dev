// What a repair would do to the subledgers and registers, before anything is posted (plan step 11
// §2.3): today's difference of every party and register account it touches, from the finders the
// health check uses, plus the change the plan makes to each side. Reads only, so it runs in the READ
// ONLY dry-run. A plan row that makes one of them larger (worsens) is left to a person.
//
// The load* functions read once for many plan rows; the *Of functions are pure.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { computeImpactDecimal } from '../../utils/accountBalance';
import { businessToday } from '../../utils/businessDate';
import { findFixedAssetRegisterDiffs } from '../assets/fixedAssetRegisterCheck';
import { findEmployeeAdvanceDiffs } from '../employeeAdvanceCheck';
import { findGuaranteeRegisterDiffs } from '../guarantees/guaranteeRegisterCheck';
import { REGISTER_ACCOUNT_ROLES, loadControlAccountMap, type RegisterAccountRole } from '../ledger/accountGuard';
import { findApSubledgerDiffs, findArSubledgerDiffs, findCustomerDepositDiffs, type PartySubledgerDiff } from '../ledger/arSubledgerCheck';
import type { Day } from '../ledger/ledgerQueries';
import { ADJUSTMENT_SIGN } from '../ledger/partyAdjustments';
import { ASSET_REGISTER_ROLES } from '../ledger/registerRoles';
import { findReimbursePayableDiffs } from '../paymentRequest/reimbursePayableCheck';
import { findAccruedPayableDiffs, findVendorDepositDiffs } from '../purchasing/purchaseSubledgerCheck';
import { loadRepairPartyRoles, type RepairPartyRole } from './repairParties';
import type { ImpactRow } from './repairPlan';

type Tx = Prisma.TransactionClient;

export type { ImpactRow };

/** ImpactRow.key of the ledger rows without a party. */
export const NO_PARTY_KEY = 'none';

/** ImpactRow.role of the inventory ledger against its value book. */
export const INVENTORY_VS_GL = 'Inventory vs GL';

/** Differences up to this amount are rounding, as in the subledger checks. */
const TOLERANCE = new Decimal('0.01');
const ZERO = new Decimal(0);
const dec = (v: { toString(): string }) => new Decimal(v.toString());

/** A journal line the plan adds; one it takes away (a void) is the same line with its sides swapped. */
export interface ImpactLine {
  accountId: string;
  partyId?: string | null;
  debit?: Decimal.Value;
  credit?: Decimal.Value;
}

export interface PartyChange {
  lines: readonly ImpactLine[];
  /** The journal counts as a manual party adjustment (RepairJournalInput.partyAdjust): the subledger follows it. */
  partyAdjust?: boolean;
  /** What the plan changes on the documents: the receivable, payable, deposit or accrual left goes up by `delta`. */
  documents?: readonly { role: RepairPartyRole; partyId: string; delta: Decimal.Value }[];
}

export interface PartyBaseline {
  /** Account id -> party role, former accounts included. */
  roles: ReadonlyMap<string, RepairPartyRole>;
  /** `role|party` -> GL minus subledger; absent = they agree. */
  differences: ReadonlyMap<string, Decimal>;
  names: ReadonlyMap<string, string>;
}

const PARTY_FINDERS: Readonly<Record<RepairPartyRole, (tx: Tx, scope: { partyIds?: readonly string[] }) => Promise<PartySubledgerDiff[]>>> = {
  AR: findArSubledgerDiffs,
  AP: findApSubledgerDiffs,
  CUSTOMER_DEPOSIT: findCustomerDepositDiffs,
  VENDOR_DEPOSIT: findVendorDepositDiffs,
  ACCRUED_PAYABLE: findAccruedPayableDiffs,
};

/** The side that raises GL minus subledger, as each finder signs it. */
const PARTY_SIGN = { ...ADJUSTMENT_SIGN, ACCRUED_PAYABLE: 'credit' } as const satisfies Record<RepairPartyRole, string>;

const partyKey = (role: RepairPartyRole, partyId: string | null | undefined) => `${role}|${partyId ?? NO_PARTY_KEY}`;

/** Adds `amount` under `key`, in a map this module built itself. */
function add(sums: Map<string, Decimal>, key: string, amount: Decimal): void {
  sums.set(key, (sums.get(key) ?? ZERO).add(amount));
}

/** Today's subledger differences of every party the changes touch. */
export async function loadPartyBaseline(tx: Tx, changes: readonly PartyChange[]): Promise<PartyBaseline> {
  const lines = changes.flatMap((c) => c.lines);
  const roles = await loadRepairPartyRoles(tx, lines.map((l) => l.accountId));
  const touched = [
    ...lines.flatMap((l) => { const role = roles.get(l.accountId); return role ? [{ role, partyId: l.partyId ?? null }] : []; }),
    ...changes.flatMap((c) => c.documents ?? []),
  ];
  const differences = new Map<string, Decimal>();
  for (const role of new Set(touched.map((t) => t.role))) {
    const ids = [...new Set(touched.filter((t) => t.role === role).map((t) => t.partyId))];
    // The finders leave the rows without a party out of a run scoped to parties.
    const partyIds = ids.filter((id): id is string => id !== null);
    const rows = await PARTY_FINDERS[role](tx, partyIds.length < ids.length ? {} : { partyIds });
    for (const r of rows) add(differences, partyKey(role, r.partyId), dec(r.difference));
  }
  const parties = await tx.party.findMany({
    where: { id: { in: [...new Set(touched.flatMap((t) => (t.partyId ? [t.partyId] : [])))] } }, select: { id: true, name: true },
  });
  return { roles, differences, names: new Map(parties.map((p) => [p.id, p.name])) };
}

/** One row per party and role the change touches, whether or not its difference moves. */
export function partyImpactOf(baseline: PartyBaseline, change: PartyChange): ImpactRow[] {
  const deltas = new Map<string, Decimal>();
  const parts = new Map<string, { role: RepairPartyRole; partyId: string | null }>();
  const note = (role: RepairPartyRole, partyId: string | null, delta: Decimal) => {
    parts.set(partyKey(role, partyId), { role, partyId });
    add(deltas, partyKey(role, partyId), delta);
  };
  for (const l of change.lines) {
    const role = baseline.roles.get(l.accountId);
    if (!role) continue;
    const debit = new Decimal(l.debit ?? 0).minus(l.credit ?? 0);
    // The deposit and accrual subledgers have no manual adjustment (findCustomerDepositDiffs, findVendorDepositDiffs, findAccruedPayableDiffs).
    const followed = change.partyAdjust === true && !!l.partyId && (role === 'AR' || role === 'AP');
    note(role, l.partyId ?? null, followed ? ZERO : PARTY_SIGN[role] === 'debit' ? debit : debit.neg());
  }
  for (const d of change.documents ?? []) note(d.role, d.partyId, new Decimal(d.delta).neg());
  return [...parts].map(([key, { role, partyId }]): ImpactRow => {
    const before = baseline.differences.get(key) ?? ZERO;
    const label = partyId ? baseline.names.get(partyId) ?? partyId : '(tanpa pihak)';
    return { scope: 'party', role, key: partyId ?? NO_PARTY_KEY, label, before, after: before.add(deltas.get(key) ?? ZERO) };
  });
}

/** partyImpactOf for one change on its own. */
export async function partyImpact(tx: Tx, change: PartyChange): Promise<ImpactRow[]> {
  return partyImpactOf(await loadPartyBaseline(tx, [change]), change);
}

export interface RegisterChange {
  lines: readonly ImpactLine[];
  /** What the plan changes in a register: the register balance of the account goes up by `delta`, signed as the finder signs it. */
  registers?: readonly { role: RegisterAccountRole; accountId: string; delta: Decimal.Value }[];
}

interface Register {
  roles: readonly RegisterAccountRole[];
  find: (tx: Tx, opts: { asOf: Day }) => Promise<readonly { accountId: string; difference: { toString(): string } }[]>;
}

const REGISTERS: readonly Register[] = [
  { roles: ASSET_REGISTER_ROLES, find: findFixedAssetRegisterDiffs },
  { roles: ['PROJECT_GUARANTEE'], find: findGuaranteeRegisterDiffs },
  { roles: ['EMPLOYEE_ADVANCE'], find: findEmployeeAdvanceDiffs },
  { roles: ['EMPLOYEE_REIMBURSE_PAYABLE'], find: findReimbursePayableDiffs },
];

export interface RegisterBaseline {
  /** Account id -> its register roles; the first one of each register names the row. */
  roles: ReadonlyMap<string, readonly RegisterAccountRole[]>;
  accounts: ReadonlyMap<string, { label: string; rootType: string }>;
  /** `role|account` -> GL minus register; absent = they agree. */
  differences: ReadonlyMap<string, Decimal>;
}

/** The register role an account is reported under, per register that keeps something on it. */
function registerRowsOf(held: readonly RegisterAccountRole[]): RegisterAccountRole[] {
  return REGISTERS.flatMap((r) => r.roles.filter((role) => held.includes(role)).slice(0, 1));
}

/** Register differences, at the end of `asOf` (default today), of every register account the changes touch. */
export async function loadRegisterBaseline(
  tx: Tx, changes: readonly RegisterChange[], { asOf, now }: { asOf?: Day; now?: Date } = {},
): Promise<RegisterBaseline> {
  const ids = [...new Set(changes.flatMap((c) => [...c.lines, ...(c.registers ?? [])].map((l) => l.accountId)))];
  const control = await loadControlAccountMap(tx, REGISTER_ACCOUNT_ROLES);
  const roles = new Map(ids.flatMap((id): [string, RegisterAccountRole[]][] => {
    const named = changes.flatMap((c) => (c.registers ?? []).filter((r) => r.accountId === id).map((r) => r.role as string));
    const held = REGISTER_ACCOUNT_ROLES.filter((role) => named.includes(role) || control.get(id)?.includes(role));
    return held.length > 0 ? [[id, held]] : [];
  }));
  const differences = new Map<string, Decimal>();
  for (const register of REGISTERS) {
    if (![...roles.values()].some((held) => held.some((role) => register.roles.includes(role)))) continue;
    // One account may have two rows (fixed assets: old disposals apart from the rest).
    for (const row of await register.find(tx, { asOf: asOf ?? businessToday(now) })) {
      const role = registerRowsOf(roles.get(row.accountId) ?? []).find((r) => register.roles.includes(r));
      if (role) add(differences, `${role}|${row.accountId}`, dec(row.difference));
    }
  }
  const accounts = await tx.account.findMany({
    where: { id: { in: [...roles.keys()] } }, select: { id: true, accountNumber: true, name: true, rootType: true },
  });
  return { roles, differences, accounts: new Map(accounts.map((a) => [a.id, { label: `${a.accountNumber} ${a.name}`, rootType: a.rootType }])) };
}

/** One row per register account the change touches (two when two registers share the account). */
export function registerImpactOf(baseline: RegisterBaseline, change: RegisterChange): ImpactRow[] {
  const touched = [...new Set([...change.lines, ...(change.registers ?? [])].map((l) => l.accountId))].filter((id) => baseline.roles.has(id));
  return touched.flatMap((accountId) => registerRowsOf(baseline.roles.get(accountId)!).map((role): ImpactRow => {
    const account = baseline.accounts.get(accountId);
    // The reimbursement payable is signed credit - debit whatever its root type (findReimbursePayableDiffs).
    const rootType = role === 'EMPLOYEE_REIMBURSE_PAYABLE' ? 'LIABILITY' : account?.rootType ?? 'ASSET';
    const gl = change.lines.filter((l) => l.accountId === accountId)
      .reduce((sum, l) => sum.add(dec(computeImpactDecimal(rootType, String(l.debit ?? 0), String(l.credit ?? 0)))), ZERO);
    const sameRegister = REGISTERS.find((r) => r.roles.includes(role))!.roles;
    const register = (change.registers ?? []).filter((r) => r.accountId === accountId && sameRegister.includes(r.role))
      .reduce((sum, r) => sum.add(r.delta), ZERO);
    const before = baseline.differences.get(`${role}|${accountId}`) ?? ZERO;
    return { scope: 'register', role, key: accountId, label: account?.label ?? accountId, before, after: before.add(gl).minus(register) };
  }));
}

/** registerImpactOf for one change on its own. */
export async function registerImpact(tx: Tx, change: RegisterChange, opts: { asOf?: Day; now?: Date } = {}): Promise<ImpactRow[]> {
  return registerImpactOf(await loadRegisterBaseline(tx, [change], opts), change);
}

/** The impact as part of a fingerprint: an approval of a row that widens a difference is one of these amounts. */
export const impactFacts = (rows: readonly ImpactRow[]): string[][] =>
  rows.map((r) => [r.scope, r.role, r.key, r.before.toFixed(2), r.after.toFixed(2)]);

/** True when a party or register account would end further from its subledger than it is now. */
export function worsens(rows: readonly ImpactRow[]): boolean {
  return rows.some((r) => r.after.abs().gt(r.before.abs().add(TOLERANCE)));
}
