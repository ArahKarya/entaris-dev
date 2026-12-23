/**
 * Opening balance per employee of the employee advance account (E8-R11, plan step 10 PR-10.E2b, open
 * question #25). The account may hold money no payment request or Buku Kas row explains: advances from
 * before go-live, or posted by a manual journal before the account was closed to them. An opening names
 * who owes part of it. The money is in the ledger already, so nothing is posted; from its day on it counts
 * in the sub-ledger (employeeAdvanceLedger.ts) and is returned through the cash book (cashBookEmployee.ts).
 *
 * The openings may not exceed what the account holds beyond the registered advances, on their day and
 * now. That is read under the account rows, which every posting to them locks as well: two openings, or an
 * opening and a posting, take turns. Lock order: role moves, fiscal year, accounts; for a cancel the
 * opening, fiscal year, employee.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { z } from 'zod';
import { SYSTEM_ACCOUNT_ROLES, type SystemAccountRole } from '../types/systemAccounts';
import { addDays, businessDayOf, businessToday, startOfBusinessDay } from '../utils/businessDate';
import { STALE_STATUS, type CancelTrail } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { assertPeriodOpen, fiscalYearOn, fiscalYearRange } from '../utils/periodGuard';
import type { EmployeeAdvanceOpeningSchema } from '../utils/schemas';
import { assertAdvanceNotReturned, lockEmployees } from './cashBookEmployee';
import { lockAccounts } from './coa/accountStructure';
import { compareAdvanceAccounts } from './employeeAdvanceCheck';
import { loadAdvanceFacts } from './employeeAdvanceLedger';
import { rangeBounds, type Day } from './ledger/ledgerQueries';
import { earliestOpenYearStart, peekCutoverDate } from './ledger/openingBalance';
import { loadFormerRoleMoves } from './ledger/partyRules';
import { loadRoleTrail, openingHolding } from './ledger/roleAccountTrail';
import { STALE_STATUS_ERROR } from './paymentRequestRules';
import { NotFoundError } from './paymentRequestService';
import { findFormerResidues, lockRemaps } from './systemAccountRemap';
import { mappedAccount, type MappedAccount } from './systemAccounts';

type Tx = Prisma.TransactionClient;
type OpeningInput = z.infer<typeof EmployeeAdvanceOpeningSchema>;

/** Error code: the amount is above what the account holds beyond the registered advances. */
export const ADVANCE_OPENING_EXCEEDED = 'ADVANCE_OPENING_EXCEEDED';
/** Error code: the opening day is before the cut-over date or after today. */
export const ADVANCE_OPENING_DAY_INVALID = 'ADVANCE_OPENING_DAY_INVALID';
/** Error code: another system account role uses the account, so its balance does not show whose money it is. */
export const ADVANCE_ACCOUNT_SHARED = 'ADVANCE_ACCOUNT_SHARED';

/** After every ledger row, future-dated ones included. */
const END_OF_LEDGER: Day = '9998-12-31';

/** The day the opening counts from: the cut-over date, or the start of the next open year when its year is closed. */
async function defaultDay(tx: Tx, cutover: Day): Promise<Day> {
  const year = await fiscalYearOn(tx, startOfBusinessDay(cutover));
  return year?.isClosed ? earliestOpenYearStart(tx, addDays(fiscalYearRange(year).endDay, 1)) : cutover;
}

async function openingDay(tx: Tx, asOf: Day | undefined, now: Date): Promise<Day> {
  if (asOf !== undefined) rangeBounds({ end: asOf }); // refuses a day that does not exist
  const { day: cutover } = await peekCutoverDate(tx);
  const day = asOf ?? await defaultDay(tx, cutover);
  const today = businessToday(now);
  if (day < cutover || day > today) {
    throw new BusinessError(`Tanggal saldo awal kasbon harus antara tanggal cut-over ${cutover} dan hari ini ${today}.`, ADVANCE_OPENING_DAY_INVALID);
  }
  // Nothing is posted, so the monthly lock does not apply; the year row stays locked against a close.
  await assertPeriodOpen(tx, { date: startOfBusinessDay(day) }, 'uang muka', { ignoreLock: true });
  return day;
}

interface Unregistered {
  /** Where the money stood on the opening day. */
  accountId: string;
  /** Beyond the registered advances, on that day and now. */
  available: Decimal;
}

/**
 * What the accounts of the role held at the end of `day` and still hold now, on the account mapped
 * today, beyond the registered advances; the current account first. An account left without its
 * balance is no source: a sweep moves the money first. What a sweep would move onto the current account
 * is not free either (a cancelled document from before a role move leaves a pair of opposite residues).
 */
async function unregisteredBalances(tx: Tx, current: MappedAccount, day: Day): Promise<Unregistered[]> {
  const former = (await loadFormerRoleMoves(tx)).filter((m) => m.role === 'EMPLOYEE_ADVANCE').map((m) => m.accountId);
  const trail = await loadRoleTrail(tx, 'EMPLOYEE_ADVANCE');
  const sources = [...new Set([current.id, ...former.reverse()])].filter((id) => openingHolding(trail, id, day) === current.id);
  await lockAccounts(tx, [current.id, ...sources]);

  const facts = await loadAdvanceFacts(tx);
  const then = await compareAdvanceAccounts(tx, day, facts);
  const now = await compareAdvanceAccounts(tx, END_OF_LEDGER, facts);
  const residue = (await findFormerResidues(tx, 'EMPLOYEE_ADVANCE'))
    .filter((r) => r.toAccountId === current.id)
    .reduce((sum, r) => sum.plus(r.amount), new Decimal(0));
  const beyond = (rows: typeof then, id: string) => new Decimal(rows.find((r) => r.accountId === id)?.difference.toString() ?? 0);
  const freeNow = beyond(now, current.id).plus(residue);
  return sources.map((accountId) => ({ accountId, available: Decimal.min(beyond(then, accountId), freeNow) }));
}

/** An account another role maps too also holds that role's money. */
async function assertNotShared(tx: Tx, accountIds: readonly string[]): Promise<void> {
  const shared = await tx.systemAccountMapping.findFirst({
    where: { accountId: { in: [...accountIds] }, role: { not: 'EMPLOYEE_ADVANCE' } },
    select: { role: true, account: { select: { accountNumber: true, name: true } } }, orderBy: { role: 'asc' },
  });
  if (!shared) return;
  const role = SYSTEM_ACCOUNT_ROLES[shared.role as SystemAccountRole]?.label ?? shared.role;
  throw new BusinessError(
    `Akun ${shared.account.accountNumber} ${shared.account.name} juga dipakai peran ${role}, jadi saldonya belum tentu uang muka karyawan. Petakan Uang Muka Karyawan ke akun tersendiri dulu.`,
    ADVANCE_ACCOUNT_SHARED,
  );
}

/** The account the opening stands on: one account that covers the whole amount, balances are never added up. */
async function openingAccount(tx: Tx, amount: Decimal, day: Day): Promise<string> {
  const current = await mappedAccount(tx, 'EMPLOYEE_ADVANCE');
  const sources = await unregisteredBalances(tx, current, day);
  const source = sources.find((s) => s.available.gte(amount));
  if (source) {
    await assertNotShared(tx, [source.accountId, current.id]);
    return source.accountId;
  }
  const most = Decimal.max(0, ...sources.map((s) => s.available));
  throw new BusinessError(
    `Saldo ${current.accountNumber} ${current.name} yang belum terdaftar per karyawan Rp ${most.toFixed(2)} (per ${day} dan sekarang), kurang dari Rp ${amount.toFixed(2)}. Betulkan jumlah atau tanggalnya; kasbon Buku Kas tanpa karyawan ditetapkan karyawannya, bukan didaftarkan di sini.`,
    ADVANCE_OPENING_EXCEEDED,
  );
}

/** Registers what an employee owes of the unexplained balance. The caller owns the transaction and has checked journal.control. */
export async function registerAdvanceOpeningInTx(tx: Tx, input: OpeningInput, userId: string, now: Date = new Date()) {
  const employee = await tx.user.findUnique({ where: { id: input.employeeId }, select: { id: true, fullName: true } });
  if (!employee) throw new BusinessError(`Karyawan "${input.employeeId}" tidak ditemukan.`);
  await lockRemaps(tx);
  const day = await openingDay(tx, input.asOf, now);
  const amount = new Decimal(input.amount).toDecimalPlaces(2);
  const accountId = await openingAccount(tx, amount, day);
  const row = await tx.employeeAdvanceOpening.create({
    data: {
      employeeId: employee.id, accountId, amount: amount.toFixed(2), asOf: new Date(`${day}T00:00:00.000Z`),
      notes: input.notes || null, createdBy: userId,
    },
  });
  return { ...row, asOf: day, amount: amount.toNumber(), employeeName: employee.fullName };
}

/**
 * Takes an opening back: it counts on no date any more. Refused once the employee returned part of it,
 * or when the fiscal year of its day is closed.
 */
export async function cancelAdvanceOpeningInTx(tx: Tx, id: string, trail: CancelTrail, now: Date = new Date()) {
  const row = await tx.employeeAdvanceOpening.findUnique({ where: { id } });
  if (!row) throw new NotFoundError('Saldo awal kasbon tidak ditemukan.');
  const claimed = await tx.employeeAdvanceOpening.updateMany({ where: { id, cancelledAt: null }, data: { ...trail, cancelledAt: now } });
  if (claimed.count !== 1) throw new BusinessError(STALE_STATUS_ERROR, STALE_STATUS);

  const day = businessDayOf(row.asOf);
  await assertPeriodOpen(tx, { date: startOfBusinessDay(day) }, 'uang muka', { ignoreLock: true });
  await lockEmployees(tx, [row.employeeId]);
  const employee = await tx.user.findUnique({ where: { id: row.employeeId }, select: { fullName: true } });
  await assertAdvanceNotReturned(tx, row, day, employee?.fullName ?? row.employeeId);
  return { id, employeeId: row.employeeId, amount: Number(row.amount), asOf: day, cancelledAt: now, ...trail };
}
