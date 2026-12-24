// Project guarantees against the ledger (plan step 11 PR-11.A2; scripts/repair/e11-guarantee-register.ts): the
// plan rows; guaranteeRegisterApply.ts writes the approved ones. By key:
//   UJ-<guarantee id>    completed with something left, or settled above its amount
//   SET-<settlement id>  settled before the deposit; only reported
//   REG-<ref>            a guarantee from before the cut-over date the accountant names (guaranteeLines.ts),
//                        registered without a journal within the balance nobody registered
//   GL-<account id>      what is left of the difference of an account once the REG- rows are written; posted
//                        only when the accountant says so
// Status and registration touch no journal and no ledger row, so a closed year keeps every row of its own.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { FISCAL_YEAR_MISSING, businessDay, fiscalYearOn, fiscalYearRange } from '../../utils/periodGuard';
import type { RawAuditRow } from '../audit/registersAuditTypes';
import { guaranteesSql } from '../audit/registersAuditMoneySql';
import { UNKNOWN_ACCOUNT, loadGuaranteeFacts, registerPerAccount, type GuaranteeFacts } from '../guarantees/guaranteeAsOf';
import {
  GUARANTEE_ACCOUNT_SHARED, GUARANTEE_BALANCE_UNAVAILABLE, GUARANTEE_NOT_BEFORE_CUTOVER, checkExistingGuarantee, type CheckedGuarantee,
} from '../guarantees/guaranteeOpening';
import { GUARANTEE_ROUNDING_LIMIT, sumSettled } from '../guarantees/guaranteePosting';
import { findGuaranteeRegisterDiffs, type GuaranteeRegisterDiff } from '../guarantees/guaranteeRegisterCheck';
import { loadPartyCandidates, matchPartyCode, type PartyLite } from '../journalImportParties';
import { peekCutoverDate } from '../ledger/openingBalance';
import { loadRoleTrail, type RoleTrail } from '../ledger/roleAccountTrail';
import { mappedAccount } from '../systemAccounts';
import { exactKey, guaranteeInputOf, looseKey, type GuaranteeLine } from './guaranteeLines';
import { loadRegisterBaseline, registerImpactOf, worsens, type RegisterBaseline, type RegisterChange } from './repairImpact';
import { repairDate, type RepairJournalLine } from './repairJournal';
import { periodStatusNoLock, rowFingerprint, type ImpactRow, type PeriodStatus, type RepairPlanRow, type Tx } from './repairPlan';

export const GUARANTEE_SCRIPT = 'e11-guarantee-register';
export const STATUS_KEY = 'UJ-';
export const EARLY_KEY = 'SET-';
export const LINE_KEY = 'REG-';
export const GL_KEY = 'GL-';

/** The accounts of a test; the command line covers the whole register. */
export interface GuaranteeRegisterScope { accountIds?: readonly string[] }

const ZERO = new Decimal(0);
export const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
export const money = (v: { toString(): string }): Prisma.Decimal => new Prisma.Decimal(v.toString());

/** The impact finders and the plan each declare the row with their own Decimal. */
export const impactOf = (at: RegisterBaseline, change: RegisterChange): ImpactRow[] =>
  registerImpactOf(at, change).map((i) => ({ ...i, before: money(i.before), after: money(i.after) }));
export const worse = (rows: readonly ImpactRow[]): boolean => worsens(rows.map((r) => ({ ...r, before: dec(r.before), after: dec(r.after) })));

const NOT_WRITTEN = { originFiscalYear: null, originClosed: false } as const;

// ---- status and settlements ----

const GUARANTEE_SELECT = {
  id: true, guaranteeNumber: true, date: true, amount: true, status: true, projectName: true, fiscalYearId: true, guaranteeAccountId: true,
  party: { select: { name: true } },
  settlements: { where: { isCancelled: false }, select: { id: true, date: true, returnAmount: true, forfeitAmount: true }, orderBy: { id: 'asc' } },
} as const satisfies Prisma.ProjectGuaranteeSelect;
type Guarantee = Prisma.ProjectGuaranteeGetPayload<{ select: typeof GUARANTEE_SELECT }>;

/** The findings of the 10.0 audit this script reports; `key` is the guarantee, or the settlement. */
const STATUS_CAUSES: readonly string[] = ['completed-with-remainder', 'settled-above-amount'];
const EARLY_CAUSE = 'settled-before-deposit';

const REMAINDER_REASON = 'the status only: the remainder is in the register already. Settle it in the menu afterwards';
const SHORT_LEDGER = 'Before settling, see whether a hand-made journal took the remainder off already: the ledger holds less than the register on';
const STATUS_REASON: Readonly<Record<string, string>> = {
  'settled-above-amount': 'the settlements took more than the deposit: cancel the last one in the menu and enter it again with what was left',
  [EARLY_CAUSE]: 'cancel this settlement in the menu and enter it again on the day the money came back, or correct the deposit',
};

function statusRow(g: Guarantee, cause: string, period: PeriodStatus): RepairPlanRow {
  const left = dec(g.amount).minus(sumSettled(g.settlements));
  const cls = cause === 'completed-with-remainder' ? 'repair' : 'review';
  const rounding = left.lte(GUARANTEE_ROUNDING_LIMIT) ? ' with the rounding option' : '';
  return {
    ...NOT_WRITTEN, key: `${STATUS_KEY}${g.id}`, cls, action: 'reopen', cause, amount: money(left), fiscalYear: period.fiscalYear, yearClosed: period.yearClosed,
    fingerprint: rowFingerprint(cls, 'reopen', [g.id, g.status, g.amount, g.settlements.map((s) => [s.id, s.returnAmount, s.forfeitAmount])]),
    detail: {
      document: g.guaranteeNumber, date: businessDay(g.date), party: g.party.name, project: g.projectName, status: g.status, deposited: g.amount.toFixed(2),
      settled: sumSettled(g.settlements).toFixed(2), reason: cls === 'repair' ? `${REMAINDER_REASON}${rounding}` : STATUS_REASON[cause],
    },
  };
}

function earlyRow(g: Guarantee, settlementId: string, period: PeriodStatus): RepairPlanRow[] {
  const s = g.settlements.find(({ id }) => id === settlementId);
  if (!s) return [];
  return [{
    ...NOT_WRITTEN, key: `${EARLY_KEY}${s.id}`, cls: 'review', action: 'settlement-day', cause: EARLY_CAUSE, amount: money(sumSettled([s])),
    fiscalYear: period.fiscalYear, yearClosed: period.yearClosed, fingerprint: rowFingerprint('review', 'settlement-day', s.id),
    detail: { document: g.guaranteeNumber, date: businessDay(s.date), party: g.party.name, project: g.projectName, deposited_on: businessDay(g.date), reason: STATUS_REASON[EARLY_CAUSE] },
  }];
}

/** The rows of the guarantees whose status or settlements are wrong; `only`: guarantee ids. */
export async function statusRows(tx: Tx, scope: GuaranteeRegisterScope, only?: readonly string[]): Promise<RepairPlanRow[]> {
  const findings = (await tx.$queryRaw<RawAuditRow[]>(guaranteesSql())).filter((f) => STATUS_CAUSES.includes(f.cause) || f.cause === EARLY_CAUSE);
  const keys = findings.map((f) => f.key);
  const guarantees = await tx.projectGuarantee.findMany({
    where: {
      OR: [{ id: { in: keys } }, { settlements: { some: { id: { in: keys } } } }],
      ...(scope.accountIds ? { guaranteeAccountId: { in: [...scope.accountIds] } } : {}), ...(only ? { AND: { id: { in: [...only] } } } : {}),
    },
    select: GUARANTEE_SELECT, orderBy: { id: 'asc' },
  });
  const rows: RepairPlanRow[] = [];
  for (const g of guarantees) {
    const period = await periodStatusNoLock(tx, [{ date: g.date, fiscalYearId: g.fiscalYearId }]);
    for (const { key, cause } of findings) {
      if (key === g.id) rows.push(statusRow(g, cause, period));
      else if (cause === EARLY_CAUSE) rows.push(...earlyRow(g, key, period));
    }
  }
  return rows;
}

// ---- guarantees the accountant names ----

const REFUSED: Readonly<Record<string, { cause: string; way?: string }>> = {
  [GUARANTEE_NOT_BEFORE_CUTOVER]: { cause: 'not-before-cutover', way: 'cancel the journal it was booked with, then enter the deposit in the menu' },
  [GUARANTEE_BALANCE_UNAVAILABLE]: { cause: 'balance-unavailable' },
  [GUARANTEE_ACCOUNT_SHARED]: { cause: 'account-shared' },
  [FISCAL_YEAR_MISSING]: { cause: 'no-fiscal-year' },
};

interface PlannedLine {
  row: RepairPlanRow;
  /** Only of a row that can be written: the guarantee as the register will read it. */
  facts?: GuaranteeFacts;
}

interface Known { id: string; number: string; exact: string; loose: string }

/** The guarantees in force of these parties, as the lines are compared with them. */
async function knownOf(tx: Tx, partyIds: readonly string[]): Promise<Known[]> {
  const rows = await tx.projectGuarantee.findMany({
    where: { partyId: { in: [...partyIds] }, status: { not: 'Dibatalkan' } }, orderBy: { guaranteeNumber: 'asc' },
    select: { id: true, guaranteeNumber: true, partyId: true, date: true, amount: true, guaranteeType: true, projectName: true, referenceNo: true },
  });
  return rows.map((g) => {
    const identity = { partyId: g.partyId, day: businessDay(g.date), amount: g.amount.toFixed(2), type: g.guaranteeType, project: g.projectName, reference: g.referenceNo };
    return { id: g.id, number: g.guaranteeNumber, exact: exactKey(identity), loose: looseKey(identity) };
  });
}

interface Verdict { cls: 'review' | 'handled-elsewhere'; cause: string; reason: string }
const review = (cause: string, reason: string): Verdict => ({ cls: 'review', cause, reason });

/** Whether the guarantee is in the register, or named twice, before its balance is looked at. */
function duplicateOf(line: GuaranteeLine, identities: ReadonlyMap<string, { exact: string; loose: string }>, known: readonly Known[]): Verdict | null {
  const own = identities.get(line.ref)!;
  const registered = known.find((k) => k.exact === own.exact);
  if (registered) return { cls: 'handled-elsewhere', cause: 'already-registered', reason: `registered as ${registered.number}` };
  const others = [...identities].filter(([ref]) => ref !== line.ref);
  const twice = others.filter(([, o]) => o.exact === own.exact).map(([ref]) => ref);
  if (twice.length > 0) return review('listed-twice', `the same guarantee as ref ${twice.join(', ')}: take one line out, or tell them apart by project or reference`);
  const alike = [...known.filter((k) => k.loose === own.loose).map((k) => k.number), ...others.filter(([, o]) => o.loose === own.loose).map(([ref]) => `ref ${ref}`)];
  if (alike.length === 0 || line.not_a_duplicate === 'yes') return null;
  return review('looks-registered', `same party, day and amount as ${alike.join(', ')}: fill not_a_duplicate with yes when it is another guarantee`);
}

/** The check of the registration service, its refusals as the verdict of the row. */
async function checkLine(tx: Tx, line: GuaranteeLine, party: PartyLite, pending: readonly GuaranteeFacts[], now: Date): Promise<CheckedGuarantee | Verdict> {
  try {
    return await checkExistingGuarantee(tx, guaranteeInputOf(line, party.id), { pending, now });
  } catch (err) {
    if (!(err instanceof BusinessError)) throw err;
    const { cause, way } = REFUSED[err.code ?? ''] ?? { cause: 'refused' };
    return review(cause, [err.message, way].filter(Boolean).join(' '));
  }
}

function lineRow(line: GuaranteeLine, party: PartyLite | null, verdict: Verdict): PlannedLine {
  const { cls, cause, reason } = verdict;
  return { row: {
    ...NOT_WRITTEN, key: `${LINE_KEY}${line.ref}`, cls, action: 'register', cause, amount: money(line.amount), fiscalYear: null, yearClosed: false,
    fingerprint: rowFingerprint(cls, 'register', [line, cause]), detail: { ...line, party_name: party?.name ?? null, document: line.ref, date: line.deposit_date, reason },
  } };
}

/** The rows of the accountant's lines; each takes its amount off the balance the later ones may use. */
export async function lineRows(tx: Tx, lines: readonly GuaranteeLine[], now: Date): Promise<PlannedLine[]> {
  if (lines.length === 0) return [];
  const candidates = await loadPartyCandidates(tx, [...new Set(lines.map((l) => l.party))]);
  const matches = new Map(lines.map((l) => [l.ref, matchPartyCode(l.party, candidates)]));
  const identities = new Map(lines.flatMap((l) => {
    const match = matches.get(l.ref)!;
    if (!match.ok) return [];
    const identity = { partyId: match.party.id, day: l.deposit_date, amount: l.amount, type: l.guarantee_type, project: l.project_name, reference: l.reference_no };
    return [[l.ref, { exact: exactKey(identity), loose: looseKey(identity) }] as const];
  }));
  const known = await knownOf(tx, [...matches.values()].flatMap((m) => (m.ok ? [m.party.id] : [])));
  const planned: PlannedLine[] = [];
  for (const line of lines) {
    const match = matches.get(line.ref)!;
    const pending = planned.flatMap((p) => (p.facts ? [p.facts] : []));
    if (!match.ok) {
      planned.push(lineRow(line, null, review('party-unknown', match.message)));
      continue;
    }
    const checked = duplicateOf(line, identities, known) ?? await checkLine(tx, line, match.party, pending, now);
    planned.push('cause' in checked ? lineRow(line, match.party, checked) : await registerRow(tx, line, match.party, checked, pending, now));
  }
  return planned;
}

/** A line the service would take. It stays `review` when the account would end further from the register. */
async function registerRow(tx: Tx, line: GuaranteeLine, party: PartyLite, checked: CheckedGuarantee, pending: readonly GuaranteeFacts[], now: Date): Promise<PlannedLine> {
  const { account, heldBy, openingDay, facts } = checked;
  const registers = [{ role: 'PROJECT_GUARANTEE' as const, accountId: heldBy.id, delta: line.amount }];
  const at = await loadRegisterBaseline(tx, [{ lines: [], registers }], { now });
  const impact = impactOf(at, { lines: [], registers });
  const taken = registerPerAccount(pending, await loadRoleTrail(tx, 'PROJECT_GUARANTEE')).get(heldBy.id)?.register ?? ZERO;
  if (worse(impact.map((i) => ({ ...i, before: i.before.minus(money(taken)), after: i.after.minus(money(taken)) })))) {
    return lineRow(line, party, review('register-worsens', `account ${heldBy.accountNumber} would end further from the register: sweep the former role accounts (Settings > System Accounts) and plan again`));
  }
  const year = await fiscalYearOn(tx, startOfBusinessDay(openingDay));
  return { facts, row: {
    ...NOT_WRITTEN, key: `${LINE_KEY}${line.ref}`, cls: 'repair', action: 'register', cause: 'unregistered', amount: money(line.amount), impact,
    fiscalYear: year?.name ?? null, yearClosed: false,
    fingerprint: rowFingerprint('repair', 'register', [line, party.id, account.id, openingDay, year?.id]),
    detail: {
      ...line, party_id: party.id, party_name: party.name, document: line.ref, date: line.deposit_date, accounts: `${account.accountNumber} ${account.name}`,
      account_id: account.id, counts_from: openingDay, posting_day: businessToday(now),
    },
  } };
}

// ---- what is left per account ----

/** Ledger less register per account at the end of a day. */
export async function accountDiffs(tx: Tx, asOf: string): Promise<Map<string, GuaranteeRegisterDiff>> {
  return new Map((await findGuaranteeRegisterDiffs(tx, { asOf })).map((d) => [d.accountId, d]));
}

/**
 * What the ledger holds on the account at the end of `day` for guarantees that count from a later day only:
 * those registered after the cut-over year was closed. When a role move carried the balance over in between,
 * it is looked for on the later account, and the period of the difference is not recognized then.
 */
const opensLater = (facts: readonly GuaranteeFacts[], accountId: string, day: string): Decimal => facts
  .filter((g) => g.isOpening && !g.deposit.isCancelled && g.guaranteeAccountId === accountId && g.deposit.day > day)
  .reduce((sum, g) => sum.plus(g.deposit.amount), ZERO);

interface RegisterState { facts: readonly GuaranteeFacts[]; pending: readonly GuaranteeFacts[]; trail: RoleTrail }

/** The part of the difference on `day` that the planned registrations explain. */
const plannedOn = ({ pending, trail }: RegisterState, accountId: string, day: string): Decimal =>
  (registerPerAccount(pending, trail, day).get(accountId)?.register ?? ZERO).plus(opensLater(pending, accountId, day));

async function restOn(tx: Tx, state: RegisterState, accountId: string, day: string): Promise<Decimal> {
  const difference = (await accountDiffs(tx, day)).get(accountId)?.difference ?? ZERO;
  return dec(difference).minus(plannedOn(state, accountId, day)).minus(opensLater(state.facts, accountId, day));
}

/** restOn today, from the amount a plan row holds back for its registrations. */
export async function restNow(tx: Tx, accountId: string, today: string, planned: Decimal): Promise<{ rest: Decimal; note: string | null }> {
  const diff = (await accountDiffs(tx, today)).get(accountId);
  const rest = dec(diff?.difference ?? 0).minus(planned).minus(opensLater(await loadGuaranteeFacts(tx), accountId, today));
  return { rest, note: diff?.note ?? null };
}

interface Origin { from: 'opening' | 'closed-year' | 'open-year' | 'several-periods'; year: string | null; closed: boolean; counter: string | null }

/**
 * When the rest arose, with the counter account that follows from it: opening equity when it was there on the
 * cut-over date, retained earnings when it came in the closed years since (question #17). None is proposed for
 * the open years, where the wrong journal can still be cancelled, or when it arose in parts.
 */
async function originOf(tx: Tx, state: RegisterState, accountId: string, rest: Decimal, today: string): Promise<Origin> {
  const yearOf = (day: string) => fiscalYearOn(tx, startOfBusinessDay(day));
  const cutover = (await peekCutoverDate(tx)).day;
  const opened = await restOn(tx, state, accountId, cutover);
  if (opened.equals(rest)) {
    const year = await yearOf(cutover);
    return { from: 'opening', year: year?.name ?? null, closed: year?.isClosed ?? false, counter: (await mappedAccount(tx, 'OPENING_EQUITY')).accountNumber };
  }
  const lastClosed = (await tx.fiscalYear.findMany({ where: { isClosed: true } })).map((y) => fiscalYearRange(y).endDay).filter((d) => d >= cutover && d < today).sort().at(-1);
  const latest = lastClosed ? await restOn(tx, state, accountId, lastClosed) : opened;
  if (lastClosed && latest.equals(rest) && opened.isZero()) {
    return { from: 'closed-year', year: (await yearOf(lastClosed))?.name ?? null, closed: true, counter: (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber };
  }
  if (latest.isZero()) return { from: 'open-year', year: (await yearOf(today))?.name ?? null, closed: false, counter: null };
  return { from: 'several-periods', year: null, closed: false, counter: null };
}

const NOTE_ROW: Readonly<Record<NonNullable<GuaranteeRegisterDiff['note']>, Verdict>> = {
  remapResidue: { cls: 'handled-elsewhere', cause: 'remap-residue', reason: 'sweep the former role account in Settings > System Accounts, then plan again' },
  sharedAccount: review('shared-account', 'another system account role uses this account: give the guarantees an account of their own first'),
  accountUnknown: review('account-unknown', 'the deposit journal of these guarantees was not found: correct the guarantees first'),
};
const REST_REASON: Readonly<Record<Origin['from'], string>> = {
  opening: 'in the opening balance', 'closed-year': 'from the closed years', 'several-periods': 'it arose in several periods: name a counter account',
  'open-year': 'from an open year: cancel the journal that caused it and enter the deposit or settlement in the menu, or name a counter account',
};
const NAME_FIRST = '; a balance nobody registered can be named with --guarantees, a journal takes it off the account for good';

export const restFingerprint = (accountId: string, rest: Decimal, note: string | null, detail: Record<string, unknown>, origin: string | null, fiscalYear: string | null): string =>
  rowFingerprint('review', 'adjust-register', [accountId, rest.toFixed(2), note, detail.counter ?? null, origin, fiscalYear]);

/** The line that takes `rest` off the account, an asset. */
export const restLine = (accountId: string, rest: Decimal): RepairJournalLine & { accountId: string } =>
  ({ accountId, [rest.isPositive() ? 'credit' : 'debit']: rest.abs().toFixed(2) });

async function restRow(tx: Tx, diff: GuaranteeRegisterDiff, state: RegisterState, open: readonly string[], now: Date, today: PeriodStatus): Promise<RepairPlanRow | null> {
  const { accountId } = diff;
  const day = businessToday(now);
  const base = { key: `${GL_KEY}${accountId === UNKNOWN_ACCOUNT ? 'unknown' : accountId}`, action: 'adjust-register', fiscalYear: today.fiscalYear, yearClosed: today.yearClosed };
  const detail = {
    document: diff.accountNumber, date: day, accounts: `${diff.accountNumber} ${diff.name}`, posting_day: day, ledger: diff.gl.toFixed(2),
    register: diff.register.toFixed(2),
  };
  if (diff.note) {
    const { cls, cause, reason } = NOTE_ROW[diff.note];
    return { ...NOT_WRITTEN, ...base, cls, cause, amount: diff.difference, fingerprint: rowFingerprint(cls, cause, [accountId, diff.difference]), detail: { ...detail, reason } };
  }
  const planned = plannedOn(state, accountId, day);
  const rest = await restOn(tx, state, accountId, day);
  if (rest.isZero()) return null;
  const origin = await originOf(tx, state, accountId, rest, day);
  const at = await loadRegisterBaseline(tx, [{ lines: [{ accountId }] }], { now });
  const impact = impactOf(at, { lines: [restLine(accountId, rest)] });
  const [cause, reason] = today.cls ? [today.cls, null]
    : open.length > 0 ? ['lines-open', `correct these lines of the guarantees file or take them out first: ${open.join(' ')}`]
      : worse(impact) ? ['register-worsens', 'write the other rows of this account first, then plan again']
        : [`from-${origin.from}`, `${REST_REASON[origin.from]}${rest.isPositive() ? NAME_FIRST : ''}`];
  const facts = { ...detail, registered_by_other_rows: planned.toFixed(2), counter: origin.counter, reason };
  return {
    ...base, cls: 'review', cause, impact, amount: money(rest), originFiscalYear: origin.year, originClosed: origin.closed, detail: facts,
    ...(cause.startsWith('from-') ? { choices: origin.counter ? ['skip', 'apply', 'counter:'] : ['skip', 'counter:'] } : {}),
    fingerprint: restFingerprint(accountId, rest, null, facts, origin.year, today.fiscalYear),
  };
}

// ---- the plan ----

/** The rows of the script; `lines`: the accountant's file (parseGuaranteeLines). Reads only. */
export async function planGuaranteeRegister(tx: Tx, lines: readonly GuaranteeLine[], now: Date, scope: GuaranteeRegisterScope = {}): Promise<RepairPlanRow[]> {
  const planned = await lineRows(tx, lines, now);
  const open = planned.filter(({ row }) => row.cls === 'review').map(({ row }) => row.key);
  const state: RegisterState = {
    facts: await loadGuaranteeFacts(tx), pending: planned.flatMap((p) => (p.facts ? [p.facts] : [])), trail: await loadRoleTrail(tx, 'PROJECT_GUARANTEE'),
  };
  const today = await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]);
  const rests: RepairPlanRow[] = [];
  const diffs = [...(await accountDiffs(tx, businessToday(now))).values()].filter((d) => !scope.accountIds || scope.accountIds.includes(d.accountId));
  for (const diff of diffs) {
    const row = await restRow(tx, diff, state, open, now, today);
    if (row) rests.push(row);
  }
  const short = diffs.filter((d) => d.difference.isNegative()).map((d) => d.accountNumber);
  const statuses = (await statusRows(tx, scope)).map((row) => (row.cls === 'repair' && short.length > 0
    ? { ...row, detail: { ...row.detail, reason: `${row.detail.reason}. ${SHORT_LEDGER} ${short.join(' ')}` } } : row));
  return [...statuses, ...planned.map((p) => p.row), ...rests];
}
