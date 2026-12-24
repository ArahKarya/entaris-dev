// Employee advances against the ledger (plan step 11 PR-11.A3; scripts/repair/e11-employee-advance.ts): the plan
// rows; employeeAdvanceApply.ts writes the approved ones. Five kinds, by key:
//   ADV-<row id>, RET-<row id>     a posted cash book advance or return without an employee gets the one the
//                                  accountant answered (employeeAdvanceAnswers.ts)
//   OPENING-<user id>-<YYYYMMDD>   an employee owes part of the money nobody is named for
//   PR-<request id>                a paid advance without a settlement status is opened, or linked to the journal
//                                  that closed it by hand (employeeAdvanceClosing.ts)
//   REST-<account id>              the difference no other row explains
// The first four post nothing and touch no journal or ledger row, so a closed year does not stop them; the
// OPENING service refuses a closed year by itself.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, businessDayOf, businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { advanceRemainingOn, suggestEmployee, type AdvanceMovement } from '../../utils/cashBookAdvance';
import { BusinessError } from '../../utils/errors';
import { fiscalYearRange } from '../../utils/periodGuard';
import { CASH_BOOK_ADVANCE_EXCEEDED, loadAdvanceMovements, loadEmployeeRefs, resolveEmployeePick, type AdvanceOpening, type PostedAdvanceRow } from '../cashBookEmployee';
import { compareAdvanceAccounts, type AdvanceAccountRow } from '../employeeAdvanceCheck';
import { loadAdvanceFacts, type AdvanceFacts, type RequestAdvance } from '../employeeAdvanceLedger';
import { peekAdvanceOpening, peekOpeningDay } from '../employeeAdvanceOpening';
import { accountHolding, loadRoleTrail, openingHolding, type RoleTrail } from '../ledger/roleAccountTrail';
import { ADVANCE_KEY, OPENING_KEY, REQUEST_KEY, REST_KEY, RETURN_KEY, type AdvanceAnswers } from './employeeAdvanceAnswers';
import { closesRequest, creditsSince, linkFits, loadUnexplainedCredits, matchingReturns, type UnexplainedCredit } from './employeeAdvanceClosing';
import { loadRegisterBaseline, registerImpactOf, type RegisterBaseline, type RegisterChange } from './repairImpact';
import { repairDate } from './repairJournal';
import { periodStatusNoLock, rowFingerprint, type ImpactRow, type PeriodStatus, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';

export const EMPLOYEE_ADVANCE_SCRIPT = 'e11-employee-advance';
export const LINK = 'link-closing:';
export const OPEN = 'open';

/** The documents and accounts of a test; the command line covers the whole register. */
export interface AdvanceRepairScope { from?: string; accountIds?: readonly string[] }

export const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
export const money = (v: { toString(): string }): Prisma.Decimal => new Prisma.Decimal(v.toString());

/** What a row does to an advance account: `register` is added to the advances registered on it. */
export const registerChange = (accountId: string, register: Decimal, lines: RegisterChange['lines'] = []): RegisterChange =>
  ({ lines, registers: register.isZero() && lines.length > 0 ? [] : [{ role: 'EMPLOYEE_ADVANCE', accountId, delta: register }] });
/** The impact finders and the plan each declare the row with their own Decimal. */
export const impactOf = (at: RegisterBaseline, change: RegisterChange): ImpactRow[] =>
  registerImpactOf(at, change).map((i) => ({ ...i, before: money(i.before), after: money(i.after) }));

interface Verdict {
  cls: RepairClass;
  cause: string;
  reason: string | null;
  choices?: readonly string[];
}

interface PlanWorld {
  now: Date;
  today: string;
  facts: AdvanceFacts;
  trail: RoleTrail;
  /** Register differences today, by account. */
  diffs: ReadonlyMap<string, AdvanceAccountRow>;
  users: readonly { id: string; username: string; fullName: string }[];
  inScope: (day: string) => boolean;
  yearOf: (day: string) => Promise<PeriodStatus>;
  /** Account id -> number. */
  accounts: ReadonlyMap<string, string>;
  /** Register baseline of the accounts in `diffs`. */
  at: RegisterBaseline;
}

/** Ledger less register of an account at the end of a day. */
export async function differenceOn(tx: Tx, accountId: string, day: string): Promise<Decimal> {
  return dec((await compareAdvanceAccounts(tx, day)).find((r) => r.accountId === accountId)?.difference ?? 0);
}

/** The year columns of a row about one document: the year it is dated in. */
async function baseRow(w: PlanWorld, day: string): Promise<Pick<RepairPlanRow, 'fiscalYear' | 'yearClosed' | 'originFiscalYear' | 'originClosed'>> {
  const { fiscalYear, yearClosed } = await w.yearOf(day);
  return { fiscalYear, yearClosed, originFiscalYear: fiscalYear, originClosed: yearClosed };
}

/** Cause of a row a service would refuse. */
const causeOf = (code: string | undefined): string => (code ?? 'refused').toLowerCase().replaceAll('_', '-');

/** The first of a list, the others counted. */
const shorten = (list: readonly string[], most = 10): string => `${list.slice(0, most).join(', ')}${list.length > most ? ` (+${list.length - most})` : ''}`;

const userOf = (w: PlanWorld, username: string) => w.users.find((u) => u.username === username);

// ---- cash book rows ----

type Named = PostedAdvanceRow & { employeeId: string };
const isReturn = (r: PostedAdvanceRow): boolean => r.amount.isNegative();
export const cashRowKey = (r: PostedAdvanceRow): string => `${isReturn(r) ? RETURN_KEY : ADVANCE_KEY}${r.id}`;

const ASK_EMPLOYEE = 'fill in the column employee (a username) and plan again with --answers';

/**
 * The rows without an employee. A return needs an advance of the same employee that covers it from its day on;
 * the advances and openings of this plan count, because they are written before it.
 */
async function cashRows(tx: Tx, answers: AdvanceAnswers, openings: readonly AdvanceOpening[], w: PlanWorld): Promise<RepairPlanRow[]> {
  const rows = w.facts.cashBook.filter((r) => r.employeeId === null && w.inScope(r.day));
  const links = await tx.cashBookDraftRow.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true, paymentRequestId: true } });
  const requestOf = new Map(links.map((l) => [l.id, l.paymentRequestId]));
  const refs = await loadEmployeeRefs(tx, w.users.map((u) => u.id), requestOf.values());
  const answered = (r: PostedAdvanceRow) => userOf(w, answers.employees.get(cashRowKey(r)) ?? '');
  const refusalOf = (r: PostedAdvanceRow, employeeId: string): string | null => {
    const pick = resolveEmployeePick({ employeeId, paymentRequestId: requestOf.get(r.id) ?? null }, refs);
    return pick.ok ? null : pick.error;
  };

  const stored = await loadAdvanceMovements(tx, w.users.map((u) => u.id));
  const planned = rows.flatMap((r): Named[] => {
    const user = answered(r);
    return user && !isReturn(r) && refusalOf(r, user.id) === null ? [{ ...r, employeeId: user.id }] : [];
  });
  const movements = new Map<string, AdvanceMovement[]>([...stored].map(([id, list]) =>
    [id, [...list, ...[...planned, ...openings].filter((m) => m.employeeId === id)]]));

  const out: RepairPlanRow[] = [];
  for (const r of [...rows].sort((a, b) => a.day.localeCompare(b.day) || a.number.localeCompare(b.number))) {
    const user = answered(r);
    const refusal = user && refusalOf(r, user.id);
    const mine = (user && movements.get(user.id)) ?? [];
    const remaining = advanceRemainingOn(mine, r.day);
    const exceeded = !!user && !refusal && isReturn(r) && remaining.lt(r.amount.abs());
    if (user && !refusal && isReturn(r) && !exceeded) movements.set(user.id, [...mine, r]);
    const { cls, cause, reason }: Verdict = !user ? { cls: 'review', cause: 'employee-needed', reason: ASK_EMPLOYEE }
      : refusal ? { cls: 'review', cause: 'employee-refused', reason: refusal }
        : exceeded ? { cls: 'review', cause: causeOf(CASH_BOOK_ADVANCE_EXCEEDED), reason: `on ${r.day} this employee can still return ${Decimal.max(remaining, 0).toFixed(2)}: name the advance it belongs to first, or another employee` }
          : { cls: 'repair', cause: 'without-employee', reason: null };
    const request = refs.requests.get(requestOf.get(r.id) ?? '');
    out.push({
      key: cashRowKey(r), cls, cause, action: 'assign', ...await baseRow(w, r.day), amount: money(r.amount.abs()),
      fingerprint: rowFingerprint(cls, 'assign', [r.id, r.journalEntryId, r.accountId, r.day, r.amount, requestOf.get(r.id) ?? null, user?.id ?? null, cause]),
      detail: {
        as_of: w.today, document: r.number, date: r.day, accounts: w.accounts.get(r.accountId) ?? r.accountId, description: r.description, type: isReturn(r) ? 'terima_kasbon' : 'uang_muka',
        employee: user?.username ?? null, employee_name: user?.fullName ?? null, request: request?.number ?? null, reason,
        suggested_employee: user ? null : (w.users.find((u) => u.id === request?.requesterId) ?? suggestEmployee(r.description, w.users))?.username ?? null,
      },
    });
  }
  return out;
}

// ---- opening balances ----

/** One row per answered opening that is not registered yet, and what the accepted ones will be. Together they stay within the lowest unnamed balance since their day. */
async function openingRows(tx: Tx, answers: AdvanceAnswers, heldBackRequests: number, w: PlanWorld): Promise<{ rows: RepairPlanRow[]; planned: AdvanceOpening[] }> {
  const rows: RepairPlanRow[] = [];
  const planned: AdvanceOpening[] = [];
  for (const answer of answers.openings) {
    const user = userOf(w, answer.employee)!;
    const amount = new Decimal(answer.amount);
    const day = await peekOpeningDay(tx, answer.day, w.now).catch(asRefusal);
    const isDone = w.facts.openings.some((o) => o.employeeId === user.id && o.day === day && o.amount.eq(amount));
    if (isDone) continue;
    const period = day instanceof BusinessError ? null : await w.yearOf(day);
    // Nothing is posted, so only a closed or missing year stops it, not the period lock.
    const stopped = period?.cls === 'closed-year' || period?.cls === 'no-fiscal-year' ? period.cls : null;
    const account = day instanceof BusinessError ? day : stopped ? null : await peekAdvanceOpening(tx, { amount, day }, planned).catch(asRefusal);
    const refusal = account instanceof BusinessError ? account : null;
    const cls: RepairClass = refusal ? 'review' : stopped ?? 'repair';
    const cause = refusal ? causeOf(refusal.code) : stopped ?? 'unnamed-balance';
    if (typeof account === 'string' && typeof day === 'string') {
      planned.push({ id: `planned-${rows.length}`, employeeId: user.id, notes: null, accountId: account, createdAt: w.now, day, amount });
    }
    const shown = typeof day === 'string' ? day : answer.day ?? w.today;
    rows.push({
      key: `${OPENING_KEY}${user.id}-${shown.replaceAll('-', '')}`, cls, cause, action: 'opening', ...await baseRow(w, shown), amount: money(amount),
      impact: typeof account === 'string' ? impactOf(w.at, registerChange(openingHolding(w.trail, { accountId: account, day: shown }, w.today), amount)) : undefined,
      fingerprint: rowFingerprint(cls, 'opening', [user.id, account instanceof BusinessError ? null : account, shown, amount.toFixed(2), answer.notes, cause]),
      detail: {
        as_of: w.today, date: shown, accounts: typeof account === 'string' ? w.accounts.get(account) ?? account : null, account_id: typeof account === 'string' ? account : null,
        employee: user.username, employee_name: user.fullName, notes: answer.notes || null,
        reason: refusal ? [refusal.message, ...(heldBackRequests > 0 ? ['decide the PR- rows and plan again: a request that was closed by hand takes from this balance'] : [])].join(' ')
          : stopped ? 'choose a day in an open year' : null,
      },
    });
  }
  return { rows, planned };
}

function asRefusal(err: unknown): BusinessError {
  if (err instanceof BusinessError) return err;
  throw err;
}

// ---- payment requests ----

const FOR_REQUEST = { status: 'PAID', settlementStatus: null } as const;

/** Why the advance of a request cannot be opened or linked as one amount, or null. */
function notOneAdvance(advances: readonly RequestAdvance[], total: Decimal): [string, string] | null {
  if (advances.length === 0) return ['no-advance-payment', 'paid without an active journal on an advance account: cancel the payment and pay again'];
  if (advances.length > 1 || !advances[0].amount.eq(total)) return ['advance-not-whole', 'only part of the payment is an advance, and a settlement clears the whole request: correct it with a journal (11.G1)'];
  return advances[0].cleared.length > 0 ? ['already-cleared', 'a journal in force already clears it; the settlement status was lost'] : null;
}

/** A request the accountant decides: the journals that fit it exactly are offered by number. */
async function heldBack(tx: Tx, r: RequestAdvance, credits: readonly UnexplainedCredit[], returns: readonly string[], w: PlanWorld): Promise<Verdict> {
  const difference = dec(w.diffs.get(accountHolding(w.trail, r, w.today))?.difference ?? 0);
  const whole = credits.filter((c) => closesRequest(r, c, w.trail));
  const fitting: UnexplainedCredit[] = [];
  for (const c of whole) if (linkFits(difference, r.amount, await differenceOn(tx, c.accountId, addDays(c.day, -1)))) fitting.push(c);
  const found = shorten([...credits.map((c) => `${c.number} ${c.day} ${c.amount.toFixed(2)}`), ...returns.map((n) => `cash book ${n}`)]);
  const why = fitting.length > 0 ? 'link-closing takes the journal that closed this advance, for its whole amount'
    : whole.length > 0 ? 'the journal of this amount was taken back since: linking it would move the account away from the register'
      : 'no hand-made journal credits exactly this amount on the account of the advance, so none can be linked';
  return {
    cls: 'review', cause: fitting.length > 0 ? 'closed-by-hand' : whole.length > 0 ? 'register-worsens' : 'closing-unclear',
    choices: ['skip', OPEN, ...fitting.map((c) => `${LINK}${c.number}`)],
    reason: `credited since the payment: ${found}; ${why}. open lets it be settled, which credits the account again: only when none of these closed it`,
  };
}

/** Paid advance requests without a settlement status; the register counts them in full, so opening one changes no difference. */
async function requestRows(tx: Tx, w: PlanWorld): Promise<RepairPlanRow[]> {
  const known = w.facts.requests.filter((r) => r.settlementStatus === null);
  const requests = await tx.paymentRequest.findMany({
    where: { ...FOR_REQUEST, OR: [{ type: { kind: { in: ['CASH_ADVANCE', 'TRAVEL'] } } }, { id: { in: known.map((r) => r.id) } }] },
    select: { id: true, number: true, purpose: true, totalAmount: true, paymentDate: true, journalEntryId: true, requester: { select: { username: true, fullName: true } } }, orderBy: { id: 'asc' },
  });
  const credits = await loadUnexplainedCredits(tx, w.facts);
  const out: RepairPlanRow[] = [];
  for (const p of requests) {
    const advances = known.filter((r) => r.id === p.id);
    const day = advances[0]?.day ?? businessDayOf(p.paymentDate ?? w.now);
    if (!w.inScope(day)) continue;
    const problem = notOneAdvance(advances, dec(p.totalAmount));
    const [mine, returns] = problem ? [[], []] : [creditsSince(advances[0], credits), matchingReturns(advances[0], w.facts)];
    const { cls, cause, choices, reason }: Verdict = problem ? { cls: 'review', cause: problem[0], reason: problem[1] }
      : mine.length + returns.length > 0 ? await heldBack(tx, advances[0], mine, returns, w)
        : { cls: 'repair', cause: 'no-closing-journal', reason: null };
    const holding = problem ? null : accountHolding(w.trail, advances[0], w.today);
    const link = choices?.some((c) => c.startsWith(LINK)) ?? false;
    out.push({
      key: `${REQUEST_KEY}${p.id}`, cls, cause, action: 'settlement', ...await baseRow(w, day), amount: money(p.totalAmount), choices,
      impact: holding ? impactOf(w.at, registerChange(holding, link ? dec(p.totalAmount).negated() : new Decimal(0))) : undefined,
      fingerprint: rowFingerprint(cls, 'settlement', [p.id, p.journalEntryId, p.totalAmount, day, cause, mine.map((c) => [c.journalId, c.amount]), returns, choices ?? []]),
      detail: {
        as_of: w.today, document: p.number, date: day, accounts: holding && (w.accounts.get(holding) ?? holding), account_id: holding, employee: p.requester.username, employee_name: p.requester.fullName,
        purpose: p.purpose, reason,
      },
    });
  }
  return out;
}

// ---- what is left per account ----

/** The closed year whose end already had the whole difference; null when it arose, or changed, since. */
async function closedOrigin(tx: Tx, accountId: string, rest: Decimal, today: string): Promise<string | null> {
  const closed = (await tx.fiscalYear.findMany({ where: { isClosed: true } })).map((y) => ({ name: y.name, end: fiscalYearRange(y).endDay })).filter((y) => y.end < today);
  const last = closed.sort((a, b) => a.end.localeCompare(b.end)).at(-1);
  return last && (await differenceOn(tx, accountId, last.end)).eq(rest) ? last.name : null;
}

/** What may be done about the rest of an account; `origin` = the closed year it comes from. */
function restVerdict(diff: AdvanceAccountRow, rest: Decimal, stopped: PeriodStatus['cls'], origin: string | null, waiting: readonly string[]): Verdict {
  if (diff.note === 'remapResidue') return { cls: 'handled-elsewhere', cause: 'remap-residue', reason: 'sweep the former account first: Settings > System Accounts' };
  if (diff.note === 'sharedAccount') return { cls: 'review', cause: 'shared-account', reason: 'another system account role uses this account: map the employee advances to an account of their own first' };
  if (stopped) return { cls: stopped, cause: stopped, reason: null };
  if (waiting.length > 0) return { cls: 'review', cause: 'requests-open', reason: `decide these requests first: ${shorten(waiting)}` };
  if (rest.gt(0)) return { cls: 'review', cause: 'unnamed-balance', reason: 'add an OPENING line per employee who owes part of it, and plan again with --answers' };
  // Retained earnings for an error of a closed year (question #17); nothing tells which account an open year needs.
  return origin
    ? { cls: 'review', cause: 'from-closed-year', reason: null, choices: ['skip', 'apply', 'counter:'] }
    : { cls: 'review', cause: 'from-open-year', reason: 'name the counter account', choices: ['skip', 'counter:'] };
}

async function restRow(tx: Tx, diff: AdvanceAccountRow, planned: readonly AdvanceOpening[], waiting: readonly string[], w: PlanWorld): Promise<RepairPlanRow | null> {
  const { accountId } = diff;
  const opened = planned.filter((o) => openingHolding(w.trail, o, w.today) === accountId).reduce((sum, o) => sum.plus(o.amount), new Decimal(0));
  const rest = dec(diff.difference).minus(opened);
  if (rest.isZero()) return null;
  const { cls: stopped, fiscalYear, yearClosed } = await periodStatusNoLock(tx, [{ date: repairDate({ now: w.now }) }]);
  const origin = await closedOrigin(tx, accountId, rest, w.today);
  const { cls, cause, reason, choices } = restVerdict(diff, rest, stopped, origin, waiting);
  return {
    key: `${REST_KEY}${accountId}`, cls, cause, action: 'adjust-register', choices, amount: money(rest), fiscalYear, yearClosed,
    originFiscalYear: origin ?? fiscalYear, originClosed: origin !== null,
    impact: choices && impactOf(w.at, registerChange(accountId, new Decimal(0), [restLine(accountId, rest)])),
    fingerprint: rowFingerprint(cls, 'adjust-register', [accountId, rest.toFixed(2), cause, origin, fiscalYear]),
    detail: { as_of: w.today, document: diff.accountNumber, date: w.today, accounts: `${diff.accountNumber} ${diff.name}`, ledger: diff.gl.toFixed(2), register: diff.register.toFixed(2), reason },
  };
}

/** The line that takes a difference (ledger less register) off the account; negative = the ledger is short. */
export const restLine = (accountId: string, rest: Decimal) => ({ accountId, [rest.isNegative() ? 'debit' : 'credit']: rest.abs().toFixed(2) });

// ---- the plan ----

function assertKnownEmployees(answers: AdvanceAnswers, users: PlanWorld['users']): void {
  const named = [...answers.employees.values(), ...answers.openings.map((o) => o.employee)].filter((n) => n !== '');
  const unknown = [...new Set(named)].filter((n) => !users.some((u) => u.username === n));
  if (unknown.length > 0) throw new Error(`The answers file names users that do not exist: ${unknown.join(', ')}`);
}

/** The rows of the script. Reads only, takes no lock. */
export async function planEmployeeAdvance(tx: Tx, answers: AdvanceAnswers, now: Date, scope: AdvanceRepairScope = {}): Promise<RepairPlanRow[]> {
  const today = businessToday(now);
  const facts = await loadAdvanceFacts(tx);
  const users = await tx.user.findMany({ select: { id: true, username: true, fullName: true }, orderBy: { username: 'asc' } });
  assertKnownEmployees(answers, users);
  const years = new Map<string, Promise<PeriodStatus>>();
  const accounts = new Map((await tx.account.findMany({ select: { id: true, accountNumber: true } })).map((a) => [a.id, a.accountNumber]));
  const diffs = await compareAdvanceAccounts(tx, today, facts);
  const w: PlanWorld = {
    now, today, facts, users, accounts, trail: await loadRoleTrail(tx, 'EMPLOYEE_ADVANCE'), diffs: new Map(diffs.map((r) => [r.accountId, r])),
    at: await loadRegisterBaseline(tx, diffs.map((r) => registerChange(r.accountId, new Decimal(0))), { now }),
    inScope: (day) => scope.from === undefined || day >= scope.from,
    yearOf: (day) => {
      const known = years.get(day) ?? periodStatusNoLock(tx, [{ date: startOfBusinessDay(day) }]);
      years.set(day, known);
      return known;
    },
  };
  const requests = await requestRows(tx, w);
  const heldBackRequests = requests.filter((r) => r.cls === 'review');
  const { rows: openings, planned } = await openingRows(tx, answers, heldBackRequests.length, w);
  const cash = await cashRows(tx, answers, planned, w);
  const rests: RepairPlanRow[] = [];
  for (const diff of w.diffs.values()) {
    if (diff.difference.isZero() || (scope.accountIds && !scope.accountIds.includes(diff.accountId))) continue;
    const waiting = heldBackRequests.filter((r) => (r.detail.account_id ?? diff.accountId) === diff.accountId).map((r) => String(r.detail.document));
    const row = await restRow(tx, diff, planned, waiting, w);
    if (row) rests.push(row);
  }
  return [...cash, ...openings, ...requests, ...rests];
}
