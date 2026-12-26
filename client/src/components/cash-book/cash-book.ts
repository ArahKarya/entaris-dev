/**
 * Draft Buku Kas — shared types and pure helpers for the list, review page and
 * paste/CSV dialog. The server is the source of truth for every rule (DR/CR,
 * classification, validation); the helpers here only PREVIEW edits locally
 * (live totals, balance check, which types fit a direction) before saving.
 */

import i18n from '@/i18n';

export const CB_ENDPOINT = '/cash-book-drafts';
export const CB_ROW_LIMIT = 300;
export const CB_REVIEW_THRESHOLD = 0.7;

export const DRAFT_STATUSES = ['Draft', 'PartiallyPosted', 'Posted', 'Discarded'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

export const TXN_TYPES = ['pengeluaran', 'pemasukan', 'uang_muka', 'terima_kasbon', 'lainnya'] as const;
export type TxnType = (typeof TXN_TYPES)[number];
export type Direction = 'masuk' | 'keluar';

/** Labels resolve on every read so they follow the UI language. */
export const TXN_LABEL: Readonly<Record<TxnType, string>> = Object.defineProperties(
  {} as Record<TxnType, string>,
  Object.fromEntries(
    TXN_TYPES.map((type) => [type, { enumerable: true, get: () => i18n.t(`finance:cashBook.txnType.${type}`) }]),
  ),
);

export interface CounterAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  isCash: boolean;
  role: 'EMPLOYEE_ADVANCE' | 'OTHER_EXPENSE' | 'OTHER_INCOME' | null;
}

export interface AccountsResponse {
  accounts: CounterAccount[];
  cashAccounts: CounterAccount[];
  rules: { advanceAccountId: string | null; defaultExpenseAccountId: string | null; defaultIncomeAccountId: string | null };
  limits: { maxRows: number; reviewThreshold: number };
}

/** The accounts GET /coa/flat?rule=cash_book returns: what the server's cash book rule accepts for this user. */
export const CB_ACCOUNT_RULE = 'cash_book';

/**
 * Counter accounts the row picker offers: the catalog filtered to the ids the cash book rule accepts
 * (no control account nor inventory group; tax accounts only with journal.control, E7-R7). Until
 * that list is loaded (null) the whole catalog is offered; posting checks the rule again.
 */
export function counterAccountOptions(
  accounts: readonly CounterAccount[],
  allowedIds: ReadonlySet<string> | null,
): Array<{ value: string; label: string }> {
  return accounts
    .filter((a) => !allowedIds || allowedIds.has(a.id))
    .map((a) => ({ value: a.id, label: `${a.code} · ${a.name}` }));
}

/**
 * Picker options for one row. A row already on an account the rule refuses (the engine's
 * proposal, or a row saved before E7-R7) keeps that account in its list, marked `refused`,
 * so the cell shows the account's name and the refusal is visible before posting.
 * Nothing is marked until both lists are loaded (`ready`).
 */
export function rowAccountOptions(
  options: ReadonlyArray<{ value: string; label: string; hint?: string }>,
  row: Pick<DraftRow, 'accountId' | 'accountCode' | 'accountLabel'>,
  ready: boolean,
  refusedHint: string,
): { options: Array<{ value: string; label: string; hint?: string }>; refused: boolean } {
  const { accountId } = row;
  if (!ready || !accountId || options.some((o) => o.value === accountId)) return { options: [...options], refused: false };
  const label = row.accountLabel ?? row.accountCode ?? accountId;
  return { options: [{ value: accountId, label, hint: refusedHint }, ...options], refused: true };
}

export interface DraftRow {
  id: string;
  idx: number;
  rowDate: string;
  description: string;
  amount: number;
  direction: Direction;
  txnType: TxnType;
  accountId: string | null;
  accountCode: string | null;
  accountLabel: string | null;
  confidence: number;
  needsReview: boolean;
  reason: string | null;
  isDuplicate: boolean;
  /** Number of the other draft that holds the same row, if any. */
  duplicateOf?: string | null;
  /** JV / Payment numbers of a matching ledger entry (E7-R8), JV-…/DKB-… for the same row posted from
   *  another draft; posting needs a confirmation for them. */
  duplicateRef: string | null;
  /** JV-…/DKB-… of rows posted from another draft with the same day, amount and side but another
   *  description (61); only a hint. */
  similarPosted?: string | null;
  duplicateAckAt: string | null;
  duplicateAckByName: string | null;
  /** Advance rows only (uang_muka, terima_kasbon); posting needs an employee (E8-R11). */
  employeeId: string | null;
  employeeName: string | null;
  /** The employee the description seems to name; never applied by itself. */
  suggestedEmployee: { id: string; fullName: string } | null;
  paymentRequestId: string | null;
  paymentRequestNumber: string | null;
  skip: boolean;
  userEdited: boolean;
  journalEntryId: string | null;
  journalNumber: string | null;
  postedAt: string | null;
  error: string | null;
}

export interface BalanceCheck {
  checked: boolean;
  expectedClosing: number | null;
  difference: number | null;
  ok: boolean;
  warning: string | null;
}

/** A file on a row: on the row itself, or on its journal once the row is posted. */
export interface RowAttachment {
  id: string;
  rowId: string;
  fileName: string;
}

export interface DraftDetail {
  id: string;
  draftNumber: string;
  status: DraftStatus;
  title: string;
  entryDate: string;
  cashAccountId: string;
  cashAccount: { id: string; accountNumber: string; name: string } | null;
  openingBalance: number | null;
  closingBalance: number | null;
  source: 'manual' | 'aira';
  sourceRef: string | null;
  sourceNote: string | null;
  createdVia: string | null;
  createdBy: { id: string; fullName: string } | null;
  lastError: string | null;
  postedAt: string | null;
  rows: DraftRow[];
  attachments: RowAttachment[];
  totals: { masuk: number; keluar: number; rowCount: number; activeCount: number };
  needsReviewCount: number;
  duplicateCount: number;
  ledgerDuplicateCount: number;
  balance: BalanceCheck;
}

export interface DraftListItem {
  id: string;
  draftNumber: string;
  status: DraftStatus;
  title: string;
  entryDate: string;
  source: 'manual' | 'aira';
  createdVia: string | null;
  cashAccount: { id: string; accountNumber: string; name: string } | null;
  createdBy: { id: string; fullName: string | null };
  rowCount: number;
  totalMasuk: number;
  totalKeluar: number;
  needsReviewCount: number;
  lastError: string | null;
  createdAt: string;
  postedAt: string | null;
}

/** Unsaved changes to one row (keys present = changed). */
export interface RowEdit {
  description?: string;
  amount?: number;
  date?: string;
  txnType?: TxnType;
  accountId?: string | null;
  employeeId?: string | null;
  /** The UI only takes a row off its request. */
  paymentRequestId?: null;
  skip?: boolean;
  reviewed?: boolean;
}

export type RowEdits = Readonly<Record<string, RowEdit>>;

/** Only rows without a journal can still be edited. */
export const isRowLocked = (row: Pick<DraftRow, 'journalEntryId'>): boolean => !!row.journalEntryId;

export const isEditableStatus = (status: DraftStatus): boolean => status === 'Draft' || status === 'PartiallyPosted';

export function typeFitsDirection(type: TxnType, direction: Direction): boolean {
  if (type === 'lainnya') return true;
  if (type === 'pengeluaran' || type === 'uang_muka') return direction === 'keluar';
  return direction === 'masuk';
}

export const isAdvanceType = (t: TxnType): boolean => t === 'uang_muka' || t === 'terima_kasbon';

/** Types selectable for a row's direction. */
export const typesFor = (direction: Direction): TxnType[] => TXN_TYPES.filter((t) => typeFitsDirection(t, direction));

const NO_REQUEST = { paymentRequestId: null, paymentRequestNumber: null } as const;
const NO_EMPLOYEE = { employeeId: null, employeeName: null, suggestedEmployee: null, ...NO_REQUEST } as const;

/** Employee and request of a row after the edit: leaving the advance types clears both, another employee drops the request. */
function editedEmployee(row: DraftRow, edit: RowEdit, txnType: TxnType): Partial<DraftRow> {
  if (!isAdvanceType(txnType)) return NO_EMPLOYEE;
  const request = edit.paymentRequestId === null ? NO_REQUEST : {};
  if (edit.employeeId === undefined || edit.employeeId === row.employeeId) return request;
  return { employeeId: edit.employeeId, employeeName: null, ...NO_REQUEST };
}

/** needsReview after an edit of the account, type or employee: an advance row without an employee always needs one. */
function editedNeedsReview(row: DraftRow, next: DraftRow, edit: RowEdit): boolean {
  if (isAdvanceType(next.txnType) && !next.employeeId) return true;
  if (edit.accountId !== undefined || edit.txnType !== undefined) return !next.accountId;
  if (!isAdvanceType(next.txnType) || row.employeeId) return next.needsReview;
  return !next.accountId || next.isDuplicate || awaitsLedgerAck(next) || next.confidence < CB_REVIEW_THRESHOLD;
}

/** Row as the user will see it after the pending edit (mirrors the server rules, for display only). */
export function withEdit(
  row: DraftRow,
  edit: RowEdit | undefined,
  advanceAccountId: string | null,
  labelOf: (id: string) => string | null,
): DraftRow {
  if (!edit) return row;
  const next: DraftRow = { ...row };
  if (edit.description !== undefined) next.description = edit.description;
  if (edit.amount !== undefined) next.amount = edit.amount;
  if (edit.date !== undefined) next.rowDate = edit.date;
  if (edit.skip !== undefined) next.skip = edit.skip;
  if (edit.txnType !== undefined) {
    next.txnType = edit.txnType;
    if (isAdvanceType(edit.txnType)) next.accountId = advanceAccountId;
    else if (isAdvanceType(row.txnType) && edit.accountId === undefined) next.accountId = null;
  }
  if (edit.accountId !== undefined && !isAdvanceType(next.txnType)) next.accountId = edit.accountId;
  Object.assign(next, editedEmployee(row, edit, next.txnType));
  if (edit.accountId !== undefined || edit.txnType !== undefined || edit.employeeId !== undefined) {
    next.needsReview = editedNeedsReview(row, next, edit);
  }
  if (edit.accountId !== undefined || edit.txnType !== undefined) {
    next.accountLabel = next.accountId ? labelOf(next.accountId) : null;
    next.userEdited = true;
  }
  if (edit.reviewed) {
    next.needsReview = false;
    next.userEdited = true;
  }
  return next;
}

/** Body items for PUT /:id/rows from the pending edits (empty edits dropped). */
export function toPatches(edits: RowEdits): Array<Record<string, unknown>> {
  return Object.entries(edits)
    .filter(([, e]) => Object.keys(e).length > 0)
    .map(([id, e]) => ({ id, ...e }));
}

/**
 * Merge one more change into the pending edits (immutable). A row changed to another type than an advance
 * drops the employee picked before it, which the server refuses there.
 */
export function mergeEdit(edits: RowEdits, rowId: string, change: RowEdit): RowEdits {
  const { employeeId, paymentRequestId, ...rest } = edits[rowId] ?? {};
  const leavesAdvance = change.txnType !== undefined && !isAdvanceType(change.txnType);
  const pick = leavesAdvance ? {} : { ...(employeeId !== undefined && { employeeId }), ...(paymentRequestId !== undefined && { paymentRequestId }) };
  return { ...edits, [rowId]: { ...rest, ...pick, ...change } };
}

export interface LiveTotals {
  masuk: number;
  keluar: number;
  rowCount: number;
  activeCount: number;
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export function liveTotals(rows: ReadonlyArray<Pick<DraftRow, 'amount' | 'direction' | 'skip'>>): LiveTotals {
  let masuk = 0;
  let keluar = 0;
  let active = 0;
  for (const r of rows) {
    if (r.skip) continue;
    active += 1;
    if (r.direction === 'masuk') masuk += r.amount;
    else keluar += r.amount;
  }
  return { masuk: round2(masuk), keluar: round2(keluar), rowCount: rows.length, activeCount: active };
}

/** opening + Σmasuk − Σkeluar vs closing; a warning, never a block. */
export function liveBalance(opening: number | null, closing: number | null, totals: Pick<LiveTotals, 'masuk' | 'keluar'>): BalanceCheck {
  if (opening === null || closing === null) return { checked: false, expectedClosing: null, difference: null, ok: true, warning: null };
  const expected = round2(opening + totals.masuk - totals.keluar);
  const diff = round2(closing - expected);
  return { checked: true, expectedClosing: expected, difference: diff, ok: diff === 0, warning: diff === 0 ? null : i18n.t('finance:cashBook.balanceMismatch') };
}

/** Rows still to be posted (not skipped, no journal yet). */
export const pendingRows = (rows: readonly DraftRow[]): DraftRow[] => rows.filter((r) => !r.skip && !r.journalEntryId);

/** Refs of posted rows that look like this one, while the row can still be skipped. */
export const similarPostedOf = (row: Pick<DraftRow, 'similarPosted' | 'skip' | 'journalEntryId'>): string | null =>
  row.skip || row.journalEntryId ? null : row.similarPosted ?? null;

/** A row to post that matches the ledger and has no confirmation yet: posting refuses it (E7-R8). */
export const awaitsLedgerAck = (row: Pick<DraftRow, 'duplicateRef' | 'duplicateAckAt' | 'skip' | 'journalEntryId'>): boolean =>
  !!row.duplicateRef && !row.duplicateAckAt && !row.skip && !row.journalEntryId;

/** Server error body → readable lines (rowErrors when present). */
export function errorLines(err: unknown, fallback: string): string[] {
  const data = (err as { response?: { data?: { error?: unknown; rowErrors?: unknown } } })?.response?.data;
  if (Array.isArray(data?.rowErrors) && data.rowErrors.length > 0) return data.rowErrors.map(String);
  return [typeof data?.error === 'string' && data.error ? data.error : fallback];
}

export const confidencePercent = (c: number): string => `${Math.round(c * 100)}%`;
