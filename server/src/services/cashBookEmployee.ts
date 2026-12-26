/**
 * The employee of the Buku Kas advance rows (E8-R11, plan step 10 PR-10.E1). An uang_muka or
 * terima_kasbon row posts only with an employee (users.id; someone without an account gets an inactive
 * user), and a return may not exceed what that employee still owes from the cash book itself, opening
 * balances included (employeeAdvanceOpening.ts): advances paid through a Payment Request are closed by
 * their settlement, not here. An advance that was already returned can be neither cancelled nor given
 * to someone else.
 *
 * The remaining advance is read from the active openings and the rows whose journal is still active, by
 * journal date. Posting, assigning and cancelling take one advisory lock per employee before reading
 * it, so two drafts posted at the same time cannot both use it. Lock order: draft or row, fiscal year,
 * employees by id, journal numbers and accounts (postJournal).
 */
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import type { prisma as prismaClient } from '../lib/prisma';
import { advanceRemainingOn, signedAdvance, type AdvanceMovement } from '../utils/cashBookAdvance';
import { isAdvanceType, isTxnType, mergeReasons, type TxnType } from '../utils/cashBookRules';
import { businessDayOf, businessToday } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { firstString, parseDateParam, parseListPaging } from '../utils/listQuery';
import { isAdvanceKind } from './paymentRequestRules';
import { PEOPLE_ONLY } from './serviceAccount';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prismaClient;

/** An advance row without an employee. */
export const CASH_BOOK_EMPLOYEE_REQUIRED = 'CASH_BOOK_EMPLOYEE_REQUIRED';
/** A return that points at a payment request whose settlement is still open. */
export const CASH_BOOK_USE_SETTLEMENT = 'CASH_BOOK_USE_SETTLEMENT';
/** A return above the employee's remaining cash book advance. */
export const CASH_BOOK_ADVANCE_EXCEEDED = 'CASH_BOOK_ADVANCE_EXCEEDED';

export const EMPLOYEE_REQUIRED_MESSAGE = 'Karyawan wajib dipilih untuk baris jenis "Uang muka karyawan" atau "Terima kasbon".';
export const EMPLOYEE_ONLY_ON_ADVANCE = 'Karyawan dan pengajuan hanya untuk baris jenis "Uang muka karyawan" atau "Terima kasbon".';
/** Row reason while no employee is chosen (dropped once one is). */
export const NO_EMPLOYEE_REASON = 'karyawan belum dipilih';

export const isAdvanceRow = (row: { txnType: string }): boolean => isTxnType(row.txnType) && isAdvanceType(row.txnType);

const rupiah = (v: Decimal): string => `Rp ${v.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;

// Employee and request picked on a row

export interface EmployeePick {
  employeeId: string | null;
  paymentRequestId: string | null;
}

interface RequestRef {
  id: string;
  number: string;
  requesterId: string;
  status: string;
  settlementStatus: string | null;
  type: { kind: string };
}

export interface EmployeeRefs {
  employees: ReadonlyMap<string, string>;
  requests: ReadonlyMap<string, RequestRef>;
}

const uniqueIds = (ids: Iterable<unknown>): string[] => [...new Set([...ids].filter((id): id is string => typeof id === 'string' && id !== ''))].sort();

/** The users and payment requests a set of rows names; an id that is absent from the maps does not exist. */
export async function loadEmployeeRefs(db: Db, employeeIds: Iterable<unknown>, requestIds: Iterable<unknown>): Promise<EmployeeRefs> {
  const wantedRequests = uniqueIds(requestIds);
  const requests = wantedRequests.length
    ? await db.paymentRequest.findMany({
        where: { id: { in: wantedRequests } },
        select: { id: true, number: true, requesterId: true, status: true, settlementStatus: true, type: { select: { kind: true } } },
      })
    : [];
  const wantedEmployees = uniqueIds([...employeeIds, ...requests.map((r) => r.requesterId)]);
  const employees = wantedEmployees.length
    ? await db.user.findMany({ where: { id: { in: wantedEmployees } }, select: { id: true, fullName: true } })
    : [];
  return { employees: new Map(employees.map((e) => [e.id, e.fullName])), requests: new Map(requests.map((r) => [r.id, r])) };
}

type PickResult = { ok: true; value: EmployeePick } | { ok: false; error: string };

/** Checks the employee and request picked on an advance row; a request alone names its requester as the employee. */
export function resolveEmployeePick(pick: EmployeePick, refs: EmployeeRefs): PickResult {
  if (pick.employeeId && !refs.employees.has(pick.employeeId)) return { ok: false, error: `Karyawan "${pick.employeeId}" tidak ditemukan.` };
  if (!pick.paymentRequestId) return { ok: true, value: pick };
  const request = refs.requests.get(pick.paymentRequestId);
  if (!request) return { ok: false, error: `Pengajuan "${pick.paymentRequestId}" tidak ditemukan.` };
  if (!isAdvanceKind(request.type.kind)) return { ok: false, error: `Pengajuan ${request.number} bukan pengajuan uang muka.` };
  if (pick.employeeId && pick.employeeId !== request.requesterId) {
    return { ok: false, error: `Pengajuan ${request.number} milik ${refs.employees.get(request.requesterId) ?? 'karyawan lain'}, bukan karyawan baris ini.` };
  }
  return { ok: true, value: { employeeId: request.requesterId, paymentRequestId: request.id } };
}

const NO_PICK: EmployeePick = { employeeId: null, paymentRequestId: null };

/** Employee and request proposed for a new row: a pick that cannot be used is left out, with the reason. */
export function proposedEmployee(
  src: { employeeId?: unknown; paymentRequestId?: unknown },
  txnType: TxnType,
  refs: EmployeeRefs,
): { pick: EmployeePick; reason: string | null } {
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const proposed: EmployeePick = { employeeId: text(src.employeeId), paymentRequestId: text(src.paymentRequestId) };
  const given = !!proposed.employeeId || !!proposed.paymentRequestId;
  if (!isAdvanceType(txnType)) return { pick: NO_PICK, reason: given ? EMPLOYEE_ONLY_ON_ADVANCE : null };
  const resolved = resolveEmployeePick(proposed, refs);
  if (!resolved.ok) return { pick: NO_PICK, reason: mergeReasons([resolved.error, NO_EMPLOYEE_REASON]) };
  return { pick: resolved.value, reason: resolved.value.employeeId ? null : NO_EMPLOYEE_REASON };
}

/**
 * Employee and request of a row after an edit. A row that is no longer an advance loses both; choosing
 * another employee drops a request that belongs to someone else.
 */
export function editedEmployee(p: Partial<EmployeePick>, row: EmployeePick, isAdvance: boolean, refs: EmployeeRefs): PickResult {
  if (!isAdvance) return p.employeeId || p.paymentRequestId ? { ok: false, error: EMPLOYEE_ONLY_ON_ADVANCE } : { ok: true, value: NO_PICK };
  if (p.employeeId === undefined && p.paymentRequestId === undefined) return { ok: true, value: { employeeId: row.employeeId, paymentRequestId: row.paymentRequestId } };
  const newRequest = p.paymentRequestId ?? null;
  const employeeId = p.employeeId !== undefined ? p.employeeId : newRequest ? null : row.employeeId;
  const keepsRequest = p.paymentRequestId === undefined && employeeId === row.employeeId;
  return resolveEmployeePick({ employeeId, paymentRequestId: keepsRequest ? row.paymentRequestId : newRequest }, refs);
}

/** The reason of a row without the "no employee" part. */
export const withoutEmployeeReason = (reason: string | null): string | null =>
  mergeReasons((reason ?? '').split('; ').filter((part) => part !== NO_EMPLOYEE_REASON));

// Remaining advance

/** Serialises everything that spends an employee's remaining cash book advance, until the transaction ends. */
export async function lockEmployees(tx: Tx, employeeIds: Iterable<string | null>): Promise<void> {
  for (const id of uniqueIds(employeeIds)) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`CASH_BOOK_ADVANCE:${id}`}))`;
  }
}

/** A posted uang_muka or terima_kasbon row whose journal is active. */
export interface PostedAdvanceRow extends AdvanceMovement {
  id: string;
  /** Draft number and row, e.g. "BK-202601-0001 #3". */
  number: string;
  employeeId: string | null;
  description: string;
  /** The account the row posted to. */
  accountId: string;
  journalEntryId: string;
  /** When its journal was written, not its date. */
  postedAt: Date;
}

/** The one reader of posted advance rows, by journal day; a cancelled journal takes its row out. Default: every employee, and rows without one. */
export async function loadPostedAdvanceRows(db: Db, only: { employeeIds?: readonly string[]; exceptRowId?: string } = {}): Promise<PostedAdvanceRow[]> {
  if (only.employeeIds?.length === 0) return [];
  const scope = only.employeeIds ? Prisma.sql`AND r.employee_id IN (${Prisma.join([...only.employeeIds])})` : Prisma.empty;
  const rows = await db.$queryRaw<Array<{
    id: string; draft_number: string; idx: number; employee_id: string | null; txn_type: string; description: string;
    account_id: string; amount: string; journal_entry_id: string; date: Date; created_at: Date;
  }>>`
    SELECT r.id, d.draft_number, r.idx, r.employee_id, r.txn_type, r.description, r.account_id, r.amount::text AS amount,
           r.journal_entry_id, j.date, j.created_at
      FROM cash_book_draft_rows r
      JOIN cash_book_drafts d ON d.id = r.draft_id
      JOIN journal_entries j ON j.id = r.journal_entry_id
     WHERE r.txn_type IN ('uang_muka', 'terima_kasbon')
       AND r.id <> ${only.exceptRowId ?? ''}
       AND j.status <> 'Cancelled' ${scope}
     ORDER BY j.date, d.draft_number, r.idx`;
  return rows.map((r) => ({
    id: r.id, number: `${r.draft_number} #${r.idx}`, employeeId: r.employee_id, description: r.description, accountId: r.account_id,
    journalEntryId: r.journal_entry_id, postedAt: r.created_at, day: businessDayOf(r.date), amount: signedAdvance(r.txn_type, r.amount),
  }));
}

/** An advance already in the ledger before the modules named its employee; counts from its `day` on. */
export interface AdvanceOpening extends AdvanceMovement {
  id: string;
  employeeId: string;
  notes: string | null;
  /** The account it stood on at the end of `day`, when it was registered. */
  accountId: string;
  createdAt: Date;
}

/** The one reader of opening balances, by day; a cancelled one is left out. Default: every employee. */
export async function loadAdvanceOpenings(db: Db, employeeIds?: readonly string[]): Promise<AdvanceOpening[]> {
  if (employeeIds?.length === 0) return [];
  const rows = await db.employeeAdvanceOpening.findMany({
    where: { cancelledAt: null, ...(employeeIds ? { employeeId: { in: [...employeeIds] } } : {}) },
    select: { id: true, employeeId: true, notes: true, accountId: true, asOf: true, amount: true, createdAt: true },
    orderBy: [{ asOf: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map(({ asOf, amount, ...o }) => ({ ...o, day: businessDayOf(asOf), amount: new Decimal(amount.toString()) }));
}

/**
 * What each employee owes through the cash book as signed amounts: openings on their day, advances and
 * returns on their journal day; without the row `exceptRowId`.
 */
export async function loadAdvanceMovements(db: Db, employeeIds: Iterable<string | null>, exceptRowId = ''): Promise<Map<string, AdvanceMovement[]>> {
  const ids = uniqueIds(employeeIds);
  const movements = new Map<string, AdvanceMovement[]>(ids.map((id) => [id, []]));
  const [openings, rows] = await Promise.all([loadAdvanceOpenings(db, ids), loadPostedAdvanceRows(db, { employeeIds: ids, exceptRowId })]);
  for (const { employeeId, day, amount } of [...openings, ...rows]) {
    if (employeeId) movements.get(employeeId)?.push({ day, amount });
  }
  return movements;
}

export interface OpenAdvanceRequest {
  id: string;
  number: string;
  settlementStatus: string | null;
}

/**
 * Paid advance requests of each employee that are not settled yet, oldest first. A request from before
 * settlements existed has no settlement status; its advance is as open as the others.
 */
async function loadOpenRequests(db: Db, employeeIds: Iterable<string | null>): Promise<Map<string, OpenAdvanceRequest[]>> {
  const ids = uniqueIds(employeeIds);
  const open = new Map<string, OpenAdvanceRequest[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return open;
  const requests = await db.paymentRequest.findMany({
    where: {
      requesterId: { in: ids }, status: 'PAID', type: { kind: { in: ['CASH_ADVANCE', 'TRAVEL'] } },
      OR: [{ settlementStatus: null }, { settlementStatus: { not: 'SETTLED' } }],
    },
    select: { id: true, number: true, requesterId: true, settlementStatus: true },
    orderBy: [{ paymentDate: 'asc' }, { number: 'asc' }],
  });
  for (const { requesterId, ...request } of requests) open.get(requesterId)?.push(request);
  return open;
}

// Posting

export interface AdvancePostRow extends EmployeePick {
  idx: number;
  /** YYYY-MM-DD, the date of the row and of its journal. */
  day: string;
  txnType: string;
  amount: Decimal.Value;
}

export interface AdvanceFailure {
  idx: number;
  error: string;
  code: string;
}

const MAX_REQUESTS_NAMED = 3;

function exceededMessage(name: string, row: AdvancePostRow, remaining: Decimal, requests: readonly OpenAdvanceRequest[]): string {
  // A request without a settlement status has no settlement to point at.
  const open = requests.filter((r) => r.settlementStatus !== null);
  const base = `Pengembalian ${rupiah(new Decimal(row.amount))} melebihi sisa kasbon Buku Kas ${name} per ${row.day} (${rupiah(Decimal.max(remaining, 0))}).`;
  if (open.length === 0) return base;
  const named = open.slice(0, MAX_REQUESTS_NAMED).map((r) => r.number).join(', ');
  const more = open.length > MAX_REQUESTS_NAMED ? ` (+${open.length - MAX_REQUESTS_NAMED})` : '';
  return `${base} Uang muka pengajuan ${named}${more} diselesaikan lewat Pertanggungjawaban di Pengajuan Pembayaran.`;
}

/**
 * Why a return may not point at a request that is not settled. One paid without a settlement cannot open
 * one until it is paid again; a manual journal that cleared it has to go first, or it is cleared twice.
 */
const unsettledMessage = (request: RequestRef): string =>
  request.status === 'PAID' && request.settlementStatus === null
    ? `Pengajuan ${request.number} dibayar tanpa pertanggungjawaban, jadi pengembaliannya belum bisa dicatat. Batalkan dulu jurnal manual yang pernah menutupnya (bila ada), lalu batalkan dan ulangi pembayarannya supaya pertanggungjawabannya terbuka.`
    : `Pengajuan ${request.number} belum dipertanggungjawabkan. Catat sisa uangnya lewat Pertanggungjawaban di Pengajuan Pembayaran, bukan di Buku Kas.`;

/**
 * The advance rows of one post that may not post, with their codes. `rows` are those without another
 * problem: the advances among them count for the returns of the same draft, the returns are taken in
 * date order. Takes the employee locks, which hold until the journals are committed.
 */
export async function checkAdvanceRows(tx: Tx, rows: readonly AdvancePostRow[]): Promise<AdvanceFailure[]> {
  if (rows.length === 0) return [];
  const failures: AdvanceFailure[] = rows
    .filter((r) => !r.employeeId)
    .map((r) => ({ idx: r.idx, error: EMPLOYEE_REQUIRED_MESSAGE, code: CASH_BOOK_EMPLOYEE_REQUIRED }));
  const named = rows.filter((r): r is AdvancePostRow & { employeeId: string } => !!r.employeeId);
  const employeeIds = named.map((r) => r.employeeId);
  await lockEmployees(tx, employeeIds);

  const returns = named.filter((r) => r.txnType === 'terima_kasbon').sort((a, b) => a.day.localeCompare(b.day) || a.idx - b.idx);
  if (returns.length === 0) return failures;
  const [stored, refs, open] = await Promise.all([
    loadAdvanceMovements(tx, employeeIds),
    loadEmployeeRefs(tx, employeeIds, returns.map((r) => r.paymentRequestId)),
    loadOpenRequests(tx, returns.map((r) => r.employeeId)),
  ]);
  const given = named.filter((r) => r.txnType === 'uang_muka');
  const movements = new Map([...stored].map(([id, list]) => [
    id,
    [...list, ...given.filter((r) => r.employeeId === id).map((r) => ({ day: r.day, amount: signedAdvance(r.txnType, r.amount) }))],
  ]));

  for (const row of returns) {
    const request = row.paymentRequestId ? refs.requests.get(row.paymentRequestId) : undefined;
    if (request && request.settlementStatus !== 'SETTLED') {
      failures.push({ idx: row.idx, error: unsettledMessage(request), code: CASH_BOOK_USE_SETTLEMENT });
      continue;
    }
    const mine = movements.get(row.employeeId) ?? [];
    const remaining = advanceRemainingOn(mine, row.day);
    if (remaining.lt(row.amount)) {
      const name = refs.employees.get(row.employeeId) ?? row.employeeId;
      failures.push({ idx: row.idx, error: exceededMessage(name, row, remaining, open.get(row.employeeId) ?? []), code: CASH_BOOK_ADVANCE_EXCEEDED });
      continue;
    }
    movements.set(row.employeeId, [...mine, { day: row.day, amount: signedAdvance(row.txnType, row.amount) }]);
  }
  return failures;
}

// Employee of a posted row

/**
 * Refuses to take a posted advance or an opening balance away from its employee once it was returned:
 * without it, what they owe would drop below zero on its day or later. An opening is left out by
 * cancelling it first. The caller holds the employee lock.
 */
export async function assertAdvanceNotReturned(tx: Tx, row: { id: string; employeeId: string }, day: string, employeeName: string): Promise<void> {
  const others = (await loadAdvanceMovements(tx, [row.employeeId], row.id)).get(row.employeeId) ?? [];
  if (!advanceRemainingOn(others, day).lt(0)) return;
  throw new BusinessError(
    `Kasbon ini sudah dikembalikan oleh ${employeeName}. Pindahkan atau batalkan pengembaliannya dulu.`,
    CASH_BOOK_ADVANCE_EXCEEDED,
  );
}

/**
 * For the cancel of a journal: refuses it when it posted an advance that was already returned. Holds
 * the row (its employee cannot change) and the employee lock until the transaction ends. Any other
 * journal passes, and so does an advance without an employee, which counts for nobody.
 */
export async function assertCashBookAdvanceCancellable(tx: Tx, journal: { id: string; date: Date }): Promise<void> {
  await tx.$executeRaw`SELECT id FROM cash_book_draft_rows WHERE journal_entry_id = ${journal.id} FOR UPDATE`;
  const row = await tx.cashBookDraftRow.findFirst({ where: { journalEntryId: journal.id }, select: { id: true, txnType: true, employeeId: true } });
  if (row?.txnType !== 'uang_muka' || !row.employeeId) return;
  await lockEmployees(tx, [row.employeeId]);
  const { employees } = await loadEmployeeRefs(tx, [row.employeeId], []);
  await assertAdvanceNotReturned(tx, { id: row.id, employeeId: row.employeeId }, businessDayOf(journal.date), employees.get(row.employeeId) ?? row.employeeId);
}

export interface AssignedEmployee {
  id: string;
  draftId: string;
  idx: number;
  employeeId: string;
  employeeName: string;
  previousEmployeeId: string | null;
  changed: boolean;
}

/**
 * Sets the employee of an advance row that is already posted (rows from before the employee was
 * required, or one posted for the wrong person). The general ledger does not change. A return can only
 * go to an employee who still owes that much, and an advance cannot leave an employee who already
 * returned it. Also used by the step 11 repair of old rows.
 */
export async function assignCashBookRowEmployeeInTx(tx: Tx, rowId: string, employeeId: string): Promise<AssignedEmployee> {
  await tx.$executeRaw`SELECT id FROM cash_book_draft_rows WHERE id = ${rowId} FOR UPDATE`;
  const row = await tx.cashBookDraftRow.findUnique({ where: { id: rowId } });
  if (!row) throw new BusinessError('Baris draft buku kas tidak ditemukan.');
  if (!isAdvanceRow(row)) throw new BusinessError(EMPLOYEE_ONLY_ON_ADVANCE);
  if (!row.journalEntryId) throw new BusinessError('Baris ini belum diposting; pilih karyawannya di draft Buku Kas.');
  const journal = await tx.journalEntry.findUnique({ where: { id: row.journalEntryId }, select: { status: true, date: true } });
  if (!journal || journal.status === 'Cancelled') throw new BusinessError('Jurnal baris ini sudah dibatalkan, jadi karyawannya tidak bisa ditetapkan.');

  const refs = await loadEmployeeRefs(tx, [employeeId, row.employeeId], [row.paymentRequestId]);
  const pick = resolveEmployeePick({ employeeId, paymentRequestId: row.paymentRequestId }, refs);
  if (!pick.ok) throw new BusinessError(pick.error);
  const employeeName = refs.employees.get(employeeId) ?? employeeId;
  const result = { id: row.id, draftId: row.draftId, idx: row.idx, employeeId, employeeName, previousEmployeeId: row.employeeId };
  if (row.employeeId === employeeId) return { ...result, changed: false };

  await lockEmployees(tx, [employeeId, row.employeeId]);
  const amount = new Decimal(row.amount.toString());
  const day = businessDayOf(journal.date);
  // The balance that goes down: the new employee's on a return, the previous one's on an advance.
  if (row.txnType === 'terima_kasbon') {
    const remaining = advanceRemainingOn((await loadAdvanceMovements(tx, [employeeId])).get(employeeId) ?? [], day);
    if (remaining.lt(amount)) {
      const open = (await loadOpenRequests(tx, [employeeId])).get(employeeId) ?? [];
      throw new BusinessError(exceededMessage(employeeName, { ...row, day, amount }, remaining, open), CASH_BOOK_ADVANCE_EXCEEDED);
    }
  } else if (row.employeeId) {
    await assertAdvanceNotReturned(tx, { id: row.id, employeeId: row.employeeId }, day, refs.employees.get(row.employeeId) ?? row.employeeId);
  }
  await tx.cashBookDraftRow.update({ where: { id: rowId }, data: { employeeId } });
  return { ...result, changed: true };
}

// Employee list

/**
 * Employees for an advance row: every user, inactive ones included, by name. `cashBookRemaining` is what
 * the employee can still return through the cash book on `asOf` (default today); `openRequests` are
 * the advances that are closed by their settlement instead.
 */
export async function listCashBookEmployees(db: Db, query: Record<string, unknown>, now: Date = new Date()) {
  const asOf = parseDateParam(query.asOf);
  if (asOf === null) throw new BusinessError('Format tanggal harus YYYY-MM-DD.');
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
  const search = firstString(query.search);
  const where: Prisma.UserWhereInput = { ...PEOPLE_ONLY, ...(search ? { fullName: { contains: search, mode: 'insensitive' as const } } : {}) };
  const [users, total] = await Promise.all([
    db.user.findMany({ where, select: { id: true, fullName: true, isActive: true }, orderBy: [{ fullName: 'asc' }, { id: 'asc' }], skip, take: limit }),
    db.user.count({ where }),
  ]);
  const ids = users.map((u) => u.id);
  const [movements, open] = await Promise.all([loadAdvanceMovements(db, ids), loadOpenRequests(db, ids)]);
  const day = asOf ?? businessToday(now);
  const data = users.map((u) => ({
    ...u,
    cashBookRemaining: Decimal.max(advanceRemainingOn(movements.get(u.id) ?? [], day), 0).toNumber(),
    openRequests: open.get(u.id) ?? [],
  }));
  return { data, total, page, limit, asOf: day };
}
