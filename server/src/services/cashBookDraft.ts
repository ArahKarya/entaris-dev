/**
 * Draft Buku Kas (dari nota / halaman buku kas). The AIRA Engine (or a human, via
 * paste/CSV) proposes rows; Entaris owns storage, validation, the deterministic
 * DR/CR rules (utils/cashBookRules.ts), review and posting (cashBookDraftPost.ts).
 * A draft has NO effect on the GL/ledger/balances until it is posted.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { suggestEmployee } from '../utils/cashBookAdvance';
import { generateDocumentNumber } from '../utils/documentNumber';
import {
  EDITABLE_STATUSES,
  ROW_LIMIT,
  applyRowEdit,
  balanceCheck,
  checkRowCount,
  classifyRow,
  collapseSpaces,
  computeTotals,
  duplicateKey,
  isAdvanceType,
  isTxnType,
  matchLearned,
  mergeReasons,
  normalizeDateInput,
  normalizeRowInput,
  parseMoney,
  roundMoney,
  MAX_DESCRIPTION,
  REVIEW_THRESHOLD,
  type Direction,
  type LearnedMapEntry,
  type RawRowInput,
  type TxnType,
} from '../utils/cashBookRules';
import { rowAttachments } from './cashBookAttachments';
import { assertCashAccount, resolveAdvanceAccountId } from './paymentRequestService';
import { PEOPLE_ONLY } from './serviceAccount';
import { ACCOUNT_CONTROL, cashBookRule, EMPLOYEE_REGISTER_RULE, findAccountProblems, type AccountProblem, type PostableRule } from './ledger/accountGuard';
import { REGISTER_HINTS } from './ledger/registerRoles';
import {
  CASH_BOOK_EMPLOYEE_REQUIRED, EMPLOYEE_REQUIRED_MESSAGE, NO_EMPLOYEE_REASON,
  editedEmployee, isAdvanceRow, loadEmployeeRefs, proposedEmployee, withoutEmployeeReason,
} from './cashBookEmployee';
import { CASH_BOOK_NO_LEDGER_MATCH, LedgerRefChangedError, ledgerDuplicateReason, loadLedgerMatches, loadSimilarPosted, refreshDraftLedgerDuplicates } from './cashBookLedgerMatch';

type Tx = Prisma.TransactionClient;

export const DRAFT_STATUSES = ['Draft', 'PartiallyPosted', 'Posted', 'Discarded'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
export { EDITABLE_STATUSES };
export const DUPLICATE_REASON = 'kemungkinan duplikat';
/** The other draft a row reason names as having the same row, else null. */
export const duplicateDraftIn = (reason: string | null): string | null =>
  reason?.match(/kemungkinan duplikat \(sudah ada di ([^)]+)\)/)?.[1] ?? null;
export const NOT_EDITABLE = 'Draft hanya bisa diubah selama berstatus Draft atau Sebagian Diposting.';

/** One or more rows failed validation. `rowErrors` lists every problem (row-indexed). */
export class RowErrorsError extends BusinessError {
  /**
   * `code`: set when every row failed for the same coded reason (e.g. ACCOUNT_CONTROL), so the
   * client and an approved AIRA call can branch on it. `failed`: the per-row failures with their
   * codes, as in the partial-mode result.
   */
  constructor(
    public readonly rowErrors: string[],
    code?: string,
    public readonly failed?: ReadonlyArray<{ idx: number; error: string; code?: string }>,
  ) {
    super(`Ada ${rowErrors.length} kesalahan pada baris: ${rowErrors.slice(0, 5).join(' | ')}${rowErrors.length > 5 ? ' | …' : ''}`, code);
    this.name = 'RowErrorsError';
  }
}

export interface EngineRowInput extends RawRowInput {
  txnType?: unknown;
  accountCode?: unknown;
  accountId?: unknown;
  confidence?: unknown;
  reason?: unknown;
  /** users.id of the employee of an advance row; required to post it. */
  employeeId?: unknown;
  /** The advance request the row belongs to, if any. */
  paymentRequestId?: unknown;
}

export interface CreateDraftInput {
  title?: string | null;
  entryDate: string;
  cashAccountId: string;
  openingBalance?: number | string | null;
  closingBalance?: number | string | null;
  source: 'manual' | 'aira';
  sourceRef?: string | null;
  sourceNote?: string | null;
  rows: EngineRowInput[];
}

export interface DraftActor {
  userId: string;
  via: 'mcp' | 'ui';
}

const toDay = (d: string): Date => new Date(`${d}T00:00:00.000Z`);
export const dayString = (d: Date): string => d.toISOString().slice(0, 10);

interface AccountLite {
  id: string;
  accountNumber: string;
  name: string;
  isGroup: boolean;
  isActive: boolean;
}

const accountLabel = (a: Pick<AccountLite, 'accountNumber' | 'name'>): string => `${a.accountNumber} ${a.name}`;

const ACCOUNT_SELECT = { id: true, accountNumber: true, name: true, isGroup: true, isActive: true } as const;

/** Problem text when an account cannot be a counter account, else null. */
function counterAccountProblem(a: AccountLite | null | undefined, ref: string): string | null {
  if (!a) return `akun "${ref}" tidak ditemukan`;
  if (a.isGroup) return `akun ${accountLabel(a)} adalah akun grup (pilih akun detail)`;
  if (!a.isActive) return `akun ${accountLabel(a)} tidak aktif`;
  return null;
}

/**
 * Counter accounts a draft row may never take (E7-R7, owner decision #28): control and register
 * accounts and the inventory account group, whatever the rights of whoever posts later. Tax accounts
 * depend on the poster's journal.control, so only posting checks them (cashBookDraftPost.ts).
 * Account id -> problem. The account of an advance row is checked by loadAdvanceProblem instead.
 */
async function loadControlProblems(tx: Tx, ids: Iterable<string>, rule: PostableRule = cashBookRule(true)): Promise<Map<string, AccountProblem>> {
  const problems = await findAccountProblems(tx, [...ids], rule);
  return new Map([...problems].filter(([, p]) => p.code === ACCOUNT_CONTROL));
}

/** Why the server-set account of the advance rows cannot be posted (mapped onto a control or tax account), else undefined. */
async function loadAdvanceProblem(tx: Tx, advanceAccountId: string | null): Promise<AccountProblem | undefined> {
  if (!advanceAccountId) return undefined;
  return (await loadControlProblems(tx, [advanceAccountId], EMPLOYEE_REGISTER_RULE)).get(advanceAccountId);
}

/** Row reason when a proposed counter account is a control account (the row then needs review). */
export const CONTROL_ACCOUNT_REASON = 'akun kontrol, pakai modul Pembayaran';

/** The same reason, or for a register account the module it belongs to. */
const refusedReason = (problem: AccountProblem | undefined): string =>
  (problem?.kind && (REGISTER_HINTS as Partial<Record<string, string>>)[problem.kind]) ?? CONTROL_ACCOUNT_REASON;

export async function assertCounterAccount(tx: Tx, accountId: string, cashAccountId: string): Promise<AccountLite> {
  const a = await tx.account.findUnique({ where: { id: accountId }, select: ACCOUNT_SELECT });
  const problem = counterAccountProblem(a, accountId);
  if (problem || !a) throw new BusinessError(`Akun lawan tidak valid: ${problem}.`);
  if (a.id === cashAccountId) throw new BusinessError('Akun lawan tidak boleh sama dengan akun kas.');
  const control = (await loadControlProblems(tx, [a.id])).get(a.id);
  if (control) throw new BusinessError(control.message, control.code);
  return a;
}

/** System-mapped accounts used by the rules (resolved via COA mappings, never by hardcoded numbers). */
export async function resolveRuleAccounts(tx: Tx) {
  const advanceAccountId = await resolveAdvanceAccountId(tx);
  const pick = async (role: string) =>
    (await tx.systemAccountMapping.findFirst({ where: { role }, orderBy: { sortOrder: 'asc' }, select: { accountId: true } }))?.accountId ?? null;
  const [defaultExpenseAccountId, defaultIncomeAccountId] = await Promise.all([pick('OTHER_EXPENSE'), pick('OTHER_INCOME')]);
  return { advanceAccountId, defaultExpenseAccountId, defaultIncomeAccountId };
}

async function loadLearnedMaps(tx: Tx): Promise<LearnedMapEntry[]> {
  return tx.cashBookLearnedMap.findMany({
    select: { pattern: true, txnType: true, accountId: true, hits: true },
    orderBy: [{ hits: 'desc' }, { updatedAt: 'desc' }],
    take: 3000,
  });
}

export interface RowInsert {
  idx: number;
  rowDate: Date;
  description: string;
  amount: Decimal;
  direction: Direction;
  txnType: TxnType;
  accountId: string | null;
  accountCode: string | null;
  accountLabel: string | null;
  confidence: number;
  needsReview: boolean;
  reason: string | null;
  userEdited: boolean;
  /** JV / Payment numbers of a ledger match (E7-R8), else null. */
  duplicateRef: string | null;
  employeeId: string | null;
  paymentRequestId: string | null;
}

interface PrepareContext {
  cashAccountId: string;
  fallbackDate: string;
  startIdx: number;
  /** excludes rows of this draft when searching duplicates */
  draftId?: string;
  userProvidedAccounts: boolean;
}

/** Validate + classify raw rows into insertable rows. Throws RowErrorsError listing ALL structural problems. */
async function prepareRows(tx: Tx, raw: readonly EngineRowInput[], ctx: PrepareContext): Promise<RowInsert[]> {
  const errors: string[] = [];
  const normalized: Array<{ n: Extract<ReturnType<typeof normalizeRowInput>, { ok: true }>['value']; src: EngineRowInput }> = [];
  raw.forEach((src, i) => {
    const r = normalizeRowInput(src, ctx.startIdx + i, ctx.fallbackDate);
    if (r.ok) normalized.push({ n: r.value, src });
    else errors.push(r.error);
  });
  if (errors.length > 0) throw new RowErrorsError(errors);

  const codes = new Set<string>();
  const ids = new Set<string>();
  for (const { src } of normalized) {
    if (typeof src.accountCode === 'string' && src.accountCode.trim()) {
      const c = src.accountCode.trim();
      codes.add(c);
      const first = c.split(/\s+/)[0];
      if (first) codes.add(first);
    }
    if (typeof src.accountId === 'string' && src.accountId) ids.add(src.accountId);
  }
  const accounts = await tx.account.findMany({
    where: { OR: [{ accountNumber: { in: [...codes] } }, { id: { in: [...ids] } }] },
    select: ACCOUNT_SELECT,
  });
  const byCode = new Map(accounts.map((a) => [a.accountNumber, a]));
  const byId = new Map(accounts.map((a) => [a.id, a]));

  const [rules, learnedMaps] = await Promise.all([resolveRuleAccounts(tx), loadLearnedMaps(tx)]);
  const ruleAccountIds = [rules.advanceAccountId, rules.defaultExpenseAccountId, rules.defaultIncomeAccountId].filter((id): id is string => !!id);
  const learnedAccountIds = [...new Set([...learnedMaps.map((m) => m.accountId), ...ruleAccountIds])].filter((id) => !byId.has(id));
  if (learnedAccountIds.length > 0) {
    for (const a of await tx.account.findMany({ where: { id: { in: learnedAccountIds } }, select: ACCOUNT_SELECT })) byId.set(a.id, a);
  }
  const labelOf = (id: string | null | undefined): string | null => {
    const a = id ? byId.get(id) : undefined;
    return a ? accountLabel(a) : null;
  };

  // Only the accounts a row can end up on: those named in the input, the learned matches and the rule accounts.
  const learnedOf = normalized.map(({ n }) => matchLearned(n.description, n.direction, learnedMaps));
  const candidates = [...accounts.map((a) => a.id), ...learnedOf.flatMap((m) => (m ? [m.accountId] : [])), ...ruleAccountIds];
  const control = await loadControlProblems(tx, candidates);
  const advanceProblem = await loadAdvanceProblem(tx, rules.advanceAccountId);
  const controlReason = (id: string, problem = control.get(id)): string => `akun ${labelOf(id) ?? id}: ${refusedReason(problem)}`;

  const existingKeys = await loadExistingDuplicateKeys(tx, normalized.map((x) => x.n.date), ctx.cashAccountId, ctx.draftId);
  const ledgerMatches = await loadLedgerMatches(
    tx,
    ctx.cashAccountId,
    normalized.map(({ n }) => ({ key: String(n.idx), day: n.date, amount: n.amount, direction: n.direction, description: n.description })),
    ctx.draftId,
  );
  const employeeRefs = await loadEmployeeRefs(tx, normalized.map((x) => x.src.employeeId), normalized.map((x) => x.src.paymentRequestId));
  const seenInBatch = new Map<string, number>();

  const out: RowInsert[] = [];
  for (const [i, { n, src }] of normalized.entries()) {
    let engineAccount: AccountLite | null = null;
    let accountProblem: string | null = null;
    const codeRef = typeof src.accountCode === 'string' ? src.accountCode.trim() : '';
    const idRef = typeof src.accountId === 'string' ? src.accountId : '';
    if (idRef) {
      engineAccount = byId.get(idRef) ?? null;
      accountProblem = counterAccountProblem(engineAccount, idRef);
    } else if (codeRef) {
      engineAccount = byCode.get(codeRef) ?? byCode.get(codeRef.split(/\s+/)[0] ?? '') ?? null;
      accountProblem = counterAccountProblem(engineAccount, codeRef);
    }
    // An engine (or pasted) account that is a control account is dropped like an unknown one, and the row needs review.
    // The advance account named on an advance row is the one the server sets anyway.
    const namesAdvance = engineAccount?.id === rules.advanceAccountId && isTxnType(src.txnType) && isAdvanceType(src.txnType);
    const engineControl = !accountProblem && !!engineAccount && !namesAdvance && control.has(engineAccount.id);
    if (engineControl && engineAccount) accountProblem = controlReason(engineAccount.id);
    if (accountProblem) engineAccount = null;

    // A learned map onto a control account (taught before E7-R7) is ignored, so a valid engine account still counts.
    const learnedMatch = learnedOf[i] ?? null;
    const learned = learnedMatch && !control.has(learnedMatch.accountId) ? learnedMatch : null;
    const engineType = src.txnType;
    // Rows entered by a human (paste/CSV/UI) are not "engine suggestions": no confidence ⇒ needs review unless an account is explicit.
    const confidence = ctx.userProvidedAccounts && engineAccount && src.confidence === undefined ? 1 : src.confidence;
    const result = classifyRow({
      direction: n.direction,
      engine: { txnType: engineType, accountId: engineAccount?.id ?? null, accountProblem, confidence, reason: src.reason },
      learned,
      learnedAccountLabel: labelOf(learned?.accountId),
      engineAccountLabel: engineAccount ? accountLabel(engineAccount) : null,
      cashAccountId: ctx.cashAccountId,
      advanceAccountId: rules.advanceAccountId,
      defaultExpenseAccountId: rules.defaultExpenseAccountId,
      defaultIncomeAccountId: rules.defaultIncomeAccountId,
    });

    let needsReview = result.needsReview || engineControl;
    let reason = result.reason;
    let accountId = result.accountId;
    // A default or advance account mapped onto a control account: never carry it over.
    const refused = accountId ? (isAdvanceType(result.txnType) ? advanceProblem : control.get(accountId)) : undefined;
    if (accountId && refused) {
      reason = mergeReasons([reason, controlReason(accountId, refused)]);
      accountId = null;
      needsReview = true;
    }
    // An advance row without an employee can be saved, but posting refuses it (E8-R11).
    const employee = proposedEmployee(src, result.txnType, employeeRefs);
    if (isAdvanceType(result.txnType) && !employee.pick.employeeId) needsReview = true;
    reason = mergeReasons([reason, employee.reason]);
    const key = duplicateKey(n.date, n.amount, n.direction, n.description);
    const earlier = existingKeys.get(key);
    const inBatch = seenInBatch.get(key);
    if (earlier || inBatch !== undefined) {
      needsReview = true;
      reason = mergeReasons([reason, earlier ? `${DUPLICATE_REASON} (sudah ada di ${earlier})` : `${DUPLICATE_REASON} (sama dengan baris ${inBatch})`]);
    }
    if (inBatch === undefined) seenInBatch.set(key, n.idx);
    const duplicateRef = ledgerMatches.get(String(n.idx)) ?? null;
    if (duplicateRef) {
      needsReview = true;
      reason = mergeReasons([reason, ledgerDuplicateReason(duplicateRef)]);
    }

    const acc = accountId ? byId.get(accountId) ?? null : null;
    const advanceLabel = accountId && accountId === rules.advanceAccountId ? labelOf(accountId) : null;
    out.push({
      idx: n.idx,
      rowDate: toDay(n.date),
      description: n.description,
      amount: n.amount,
      direction: n.direction,
      txnType: result.txnType,
      accountId,
      accountCode: acc?.accountNumber ?? null,
      accountLabel: acc ? accountLabel(acc) : advanceLabel,
      confidence: result.confidence,
      needsReview,
      reason,
      userEdited: false,
      duplicateRef,
      ...employee.pick,
    });
  }
  await fillMissingAccountLabels(tx, out);
  return out;
}

/** Fill code/label snapshots for accounts picked by the rules (advance/default accounts) that were not preloaded. */
async function fillMissingAccountLabels(tx: Tx, rows: RowInsert[]): Promise<void> {
  const missing = [...new Set(rows.filter((r) => r.accountId && !r.accountLabel).map((r) => r.accountId as string))];
  if (missing.length === 0) return;
  const accs = await tx.account.findMany({ where: { id: { in: missing } }, select: ACCOUNT_SELECT });
  const map = new Map(accs.map((a) => [a.id, a]));
  for (const r of rows) {
    const a = r.accountId ? map.get(r.accountId) : undefined;
    if (a && !r.accountLabel) {
      r.accountCode = a.accountNumber;
      r.accountLabel = accountLabel(a);
    }
  }
}

/** Keys of rows already present in Posted/open drafts of the same cash account (value = draft number). */
async function loadExistingDuplicateKeys(tx: Tx, dates: string[], cashAccountId: string, excludeDraftId?: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (dates.length === 0) return map;
  const sorted = [...dates].sort();
  const rows = await tx.cashBookDraftRow.findMany({
    where: {
      rowDate: { gte: toDay(sorted[0]), lte: toDay(sorted[sorted.length - 1]) },
      skip: false,
      ...(excludeDraftId ? { draftId: { not: excludeDraftId } } : {}),
      draft: { status: { in: ['Draft', 'PartiallyPosted', 'Posted'] }, cashAccountId },
    },
    select: { rowDate: true, amount: true, direction: true, description: true, draft: { select: { draftNumber: true } } },
    take: 5000,
  });
  for (const r of rows) {
    map.set(duplicateKey(dayString(r.rowDate), r.amount.toString(), r.direction as Direction, r.description), r.draft.draftNumber);
  }
  return map;
}

function parseBalance(v: number | string | null | undefined, label: string): Decimal | null {
  if (v === null || v === undefined) return null;
  const d = parseMoney(v);
  if (d === null) throw new BusinessError(`${label} bukan angka yang valid.`);
  return d;
}

export async function createCashBookDraft(tx: Tx, input: CreateDraftInput, actor: DraftActor) {
  const countError = checkRowCount(0, input.rows.length);
  if (countError) throw new BusinessError(countError);
  const entry = normalizeDateInput(input.entryDate);
  if (!entry) throw new BusinessError('Tanggal halaman buku kas tidak valid (format YYYY-MM-DD).');
  await assertCashAccount(tx, input.cashAccountId);
  const opening = parseBalance(input.openingBalance, 'Saldo awal');
  const closing = parseBalance(input.closingBalance, 'Saldo akhir');

  const rows = await prepareRows(tx, input.rows, {
    cashAccountId: input.cashAccountId,
    fallbackDate: entry,
    startIdx: 1,
    userProvidedAccounts: input.source === 'manual',
  });

  const draftNumber = await generateDocumentNumber(tx, 'DKB', new Date(), '');
  const draft = await tx.cashBookDraft.create({
    data: {
      draftNumber,
      status: 'Draft',
      title: collapseSpaces(input.title ?? '').slice(0, 200) || `Buku kas ${entry}`,
      entryDate: toDay(entry),
      cashAccountId: input.cashAccountId,
      openingBalance: opening,
      closingBalance: closing,
      source: input.source,
      sourceRef: input.sourceRef ? input.sourceRef.slice(0, 200) : null,
      sourceNote: input.sourceNote ? input.sourceNote.slice(0, 1000) : null,
      createdById: actor.userId,
      createdVia: actor.via,
    },
  });
  await tx.cashBookDraftRow.createMany({ data: rows.map((r) => ({ ...r, draftId: draft.id })) });
  return { draft, rowCount: rows.length, needsReviewCount: rows.filter((r) => r.needsReview).length };
}

/**
 * The draft, which must be editable. Locks its row, like posting does, before anything of it is read:
 * an edit waits for a post in progress and then sees which rows have a journal.
 */
async function loadEditable(tx: Tx, id: string) {
  await tx.$executeRaw`SELECT id FROM cash_book_drafts WHERE id = ${id} FOR UPDATE`;
  const draft = await tx.cashBookDraft.findUnique({ where: { id } });
  if (!draft) throw new BusinessError('Draft buku kas tidak ditemukan.');
  if (!EDITABLE_STATUSES.includes(draft.status)) throw new BusinessError(NOT_EDITABLE);
  return draft;
}

export interface HeaderPatch {
  title?: string;
  entryDate?: string;
  cashAccountId?: string;
  openingBalance?: number | string | null;
  closingBalance?: number | string | null;
  sourceNote?: string | null;
}

export async function updateDraftHeader(tx: Tx, id: string, patch: HeaderPatch) {
  const draft = await loadEditable(tx, id);
  const data: Prisma.CashBookDraftUpdateInput = {};
  if (patch.title !== undefined) data.title = collapseSpaces(patch.title).slice(0, 200) || draft.title;
  if (patch.entryDate !== undefined) {
    const d = normalizeDateInput(patch.entryDate);
    if (!d) throw new BusinessError('Tanggal halaman buku kas tidak valid (format YYYY-MM-DD).');
    data.entryDate = toDay(d);
  }
  if (patch.cashAccountId !== undefined && patch.cashAccountId !== draft.cashAccountId) {
    await assertCashAccount(tx, patch.cashAccountId);
    const clash = await tx.cashBookDraftRow.count({ where: { draftId: id, accountId: patch.cashAccountId, journalEntryId: null } });
    if (clash > 0) throw new BusinessError('Ada baris yang akun lawannya sama dengan akun kas yang baru. Ubah akun baris tersebut dulu.');
    if (draft.status === 'PartiallyPosted') throw new BusinessError('Akun kas tidak bisa diganti setelah sebagian baris diposting.');
    data.cashAccountId = patch.cashAccountId;
  }
  if (patch.openingBalance !== undefined) data.openingBalance = parseBalance(patch.openingBalance, 'Saldo awal');
  if (patch.closingBalance !== undefined) data.closingBalance = parseBalance(patch.closingBalance, 'Saldo akhir');
  if (patch.sourceNote !== undefined) data.sourceNote = patch.sourceNote ? patch.sourceNote.slice(0, 1000) : null;
  const updated = await tx.cashBookDraft.update({ where: { id }, data: { ...data, lastError: null } });
  // Another cash account has other ledger entries: the matches (and their confirmations) start over.
  if (data.cashAccountId) await refreshDraftLedgerDuplicates(tx, id);
  return updated;
}

export async function appendDraftRows(tx: Tx, id: string, rows: EngineRowInput[]) {
  const draft = await loadEditable(tx, id);
  const last = await tx.cashBookDraftRow.aggregate({ where: { draftId: id }, _max: { idx: true }, _count: { _all: true } });
  const countError = checkRowCount(last._count._all, rows.length);
  if (countError) throw new BusinessError(countError);
  const prepared = await prepareRows(tx, rows, {
    cashAccountId: draft.cashAccountId,
    fallbackDate: dayString(draft.entryDate),
    startIdx: (last._max.idx ?? 0) + 1,
    draftId: id,
    userProvidedAccounts: draft.source === 'manual',
  });
  await tx.cashBookDraftRow.createMany({ data: prepared.map((r) => ({ ...r, draftId: id })) });
  await tx.cashBookDraft.update({ where: { id }, data: { lastError: null } });
  return { added: prepared.length, needsReviewCount: prepared.filter((r) => r.needsReview).length };
}

export interface RowPatch {
  id: string;
  description?: string;
  amount?: number | string;
  date?: string;
  direction?: Direction;
  txnType?: TxnType;
  accountId?: string | null;
  skip?: boolean;
  /** Human confirms the row as it is (clears needsReview; teaches the pattern on post). */
  reviewed?: boolean;
  /** Advance rows only; null clears it. */
  employeeId?: string | null;
  /** Advance rows only; a request alone sets its requester as the employee. */
  paymentRequestId?: string | null;
}

export async function updateDraftRows(tx: Tx, id: string, patches: RowPatch[]) {
  const draft = await loadEditable(tx, id);
  if (patches.length === 0) throw new BusinessError('Tidak ada perubahan baris.');
  if (patches.length > ROW_LIMIT) throw new BusinessError(`Maksimal ${ROW_LIMIT} perubahan baris per permintaan.`);
  const rows = await tx.cashBookDraftRow.findMany({ where: { id: { in: patches.map((p) => p.id) }, draftId: id } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const { advanceAccountId } = await resolveRuleAccounts(tx);
  const errors: string[] = [];
  let controlErrors = 0;
  const updates: Array<{ id: string; data: Prisma.CashBookDraftRowUpdateInput }> = [];
  // The stored account counts too: a patch of only txnType, direction or reviewed keeps it (a row
  // saved before E7-R7, or an account that became a control account through a remap).
  const control = await loadControlProblems(
    tx,
    patches.flatMap((p) => [p.accountId, byId.get(p.id)?.accountId]).filter((a): a is string => !!a),
  );
  const advanceProblem = await loadAdvanceProblem(tx, advanceAccountId);
  const employeeRefs = await loadEmployeeRefs(
    tx,
    // The stored employee too: a patch that only clears the request keeps it.
    patches.flatMap((p) => [p.employeeId, byId.get(p.id)?.employeeId]),
    patches.flatMap((p) => [p.paymentRequestId, byId.get(p.id)?.paymentRequestId]),
  );
  let employeeErrors = 0;

  for (const p of patches) {
    const row = byId.get(p.id);
    if (!row) {
      errors.push(`Baris ${p.id} tidak ditemukan di draft ini.`);
      continue;
    }
    const at = `Baris ${row.idx}`;
    if (row.journalEntryId) {
      errors.push(`${at}: sudah diposting dan tidak bisa diubah.`);
      continue;
    }
    const data: Prisma.CashBookDraftRowUpdateInput = {};
    if (p.description !== undefined) {
      const d = collapseSpaces(p.description);
      if (!d || d.length > MAX_DESCRIPTION) {
        errors.push(`${at}: keterangan wajib diisi (maksimal ${MAX_DESCRIPTION} karakter).`);
        continue;
      }
      data.description = d;
    }
    if (p.amount !== undefined) {
      const a = parseMoney(p.amount);
      if (a === null || !a.gt(0)) {
        errors.push(`${at}: nominal harus angka lebih dari 0.`);
        continue;
      }
      data.amount = roundMoney(a);
    }
    if (p.date !== undefined) {
      const d = normalizeDateInput(p.date);
      if (!d) {
        errors.push(`${at}: tanggal tidak valid.`);
        continue;
      }
      data.rowDate = toDay(d);
    }
    if (p.skip !== undefined) data.skip = p.skip;

    const accountTouched = p.accountId !== undefined || p.txnType !== undefined || p.direction !== undefined;
    if (accountTouched) {
      const edit = applyRowEdit(
        { direction: row.direction as Direction, txnType: row.txnType as TxnType, accountId: row.accountId },
        { direction: p.direction, txnType: p.txnType, accountId: p.accountId },
        advanceAccountId,
      );
      if (!edit.ok) {
        errors.push(`${at}: ${edit.error}`);
        continue;
      }
      const next = edit.value;
      let acc: AccountLite | null = null;
      if (next.accountId) {
        const found = await tx.account.findUnique({ where: { id: next.accountId }, select: ACCOUNT_SELECT });
        const problem = counterAccountProblem(found, next.accountId);
        if (problem || !found) {
          errors.push(`${at}: ${problem}.`);
          continue;
        }
        if (found.id === draft.cashAccountId) {
          errors.push(`${at}: akun lawan tidak boleh sama dengan akun kas.`);
          continue;
        }
        const controlProblem = isAdvanceType(next.txnType) ? advanceProblem : control.get(found.id);
        if (controlProblem) {
          errors.push(`${at}: ${controlProblem.message}`);
          controlErrors += 1;
          continue;
        }
        acc = found;
      }
      data.direction = next.direction;
      data.txnType = next.txnType;
      data.accountId = acc?.id ?? null;
      data.accountCode = acc?.accountNumber ?? null;
      data.accountLabel = acc ? accountLabel(acc) : null;
      data.userEdited = true;
      data.needsReview = !acc;
      if (acc) data.confidence = 1;
    }
    const isAdvance = isAdvanceRow({ txnType: typeof data.txnType === 'string' ? data.txnType : row.txnType });
    const employee = editedEmployee(p, row, isAdvance, employeeRefs);
    if (!employee.ok) {
      errors.push(`${at}: ${employee.error}`);
      continue;
    }
    const { employeeId } = employee.value;
    if (employeeId !== row.employeeId || employee.value.paymentRequestId !== row.paymentRequestId) Object.assign(data, employee.value);
    if (isAdvance && !employeeId) {
      data.needsReview = true;
      data.reason = mergeReasons([withoutEmployeeReason(row.reason), NO_EMPLOYEE_REASON]);
    } else if (row.reason?.includes(NO_EMPLOYEE_REASON)) {
      data.reason = withoutEmployeeReason(row.reason);
      // The employee was one open question; a missing account, a possible duplicate or a type guessed
      // with low confidence stays one.
      const duplicate = row.reason.includes(DUPLICATE_REASON) || (!!row.duplicateRef && !row.duplicateAckAt);
      if (!accountTouched) data.needsReview = !row.accountId || duplicate || Number(row.confidence) < REVIEW_THRESHOLD;
    }
    if (p.reviewed) {
      if (isAdvance && !employeeId) {
        errors.push(`${at}: ${EMPLOYEE_REQUIRED_MESSAGE}`);
        employeeErrors += 1;
        continue;
      }
      const keptProblem = isTxnType(row.txnType) && isAdvanceType(row.txnType) ? advanceProblem : control.get(row.accountId ?? '');
      const kept = accountTouched ? undefined : keptProblem;
      if (kept) {
        errors.push(`${at}: ${kept.message}`);
        controlErrors += 1;
        continue;
      }
      data.userEdited = true;
      data.needsReview = false;
    }
    updates.push({ id: p.id, data: { ...data, error: null } });
  }
  // Every problem the same one: the code lets the client and AIRA branch on it, as on posting.
  if (errors.length > 0) {
    const shared = controlErrors === errors.length ? ACCOUNT_CONTROL : employeeErrors === errors.length ? CASH_BOOK_EMPLOYEE_REQUIRED : undefined;
    throw new RowErrorsError(errors, shared);
  }
  for (const u of updates) await tx.cashBookDraftRow.update({ where: { id: u.id }, data: u.data });
  // Day, amount, side and (for a posted cash book row) description decide a ledger match; a confirmation holds only while the match stays the same.
  if (patches.some((p) => p.amount !== undefined || p.date !== undefined || p.direction !== undefined || p.description !== undefined)) {
    await refreshDraftLedgerDuplicates(tx, id);
  }
  await tx.cashBookDraft.update({ where: { id }, data: { lastError: null } });
  return { updated: updates.length };
}

/**
 * A user confirms that a row matching the ledger (E7-R8) is a different transaction, so posting may
 * take it. The match is recomputed first: the confirmation is stored for the ref the user saw now.
 */
export type AckLedgerDuplicateResult =
  | { idx: number; duplicateRef: string; refused?: undefined }
  | { idx: number; duplicateRef: string | null; refused: BusinessError };

/**
 * Confirm that a row matching the ledger is another transaction. `expectedRef` is the duplicate_ref the
 * user (or the AIRA approver) saw; the match is recomputed first and the confirmation is only stored
 * when it is still that ref. A changed or vanished match comes back as `refused` instead of a throw,
 * so the caller commits the recomputed ref (the next read shows it) and then answers with the error.
 */
export async function ackLedgerDuplicate(
  tx: Tx,
  id: string,
  rowId: string,
  expectedRef: string,
  userId: string,
): Promise<AckLedgerDuplicateResult> {
  await loadEditable(tx, id);
  const before = await tx.cashBookDraftRow.findFirst({ where: { id: rowId, draftId: id }, select: { idx: true, journalEntryId: true } });
  if (!before) throw new BusinessError('Baris draft buku kas tidak ditemukan.');
  if (before.journalEntryId) throw new BusinessError(`Baris ${before.idx}: sudah diposting dan tidak bisa diubah.`);
  await refreshDraftLedgerDuplicates(tx, id);
  const row = await tx.cashBookDraftRow.findUniqueOrThrow({ where: { id: rowId }, select: { idx: true, duplicateRef: true } });
  if (!row.duplicateRef) {
    const refused = new BusinessError(`Baris ${row.idx} tidak cocok dengan entri buku besar mana pun; tidak ada yang perlu dikonfirmasi.`, CASH_BOOK_NO_LEDGER_MATCH);
    return { idx: row.idx, duplicateRef: null, refused };
  }
  if (row.duplicateRef !== expectedRef.trim()) {
    return { idx: row.idx, duplicateRef: row.duplicateRef, refused: new LedgerRefChangedError(row.idx, row.duplicateRef) };
  }
  await tx.cashBookDraftRow.update({ where: { id: rowId }, data: { duplicateAckBy: userId, duplicateAckAt: new Date(), error: null } });
  return { idx: row.idx, duplicateRef: row.duplicateRef };
}

/** Discards a draft. The files on its rows stay on them. */
export async function discardCashBookDraft(tx: Tx, id: string): Promise<void> {
  const res = await tx.cashBookDraft.updateMany({ where: { id, status: 'Draft' }, data: { status: 'Discarded' } });
  if (res.count === 0) throw new BusinessError('Hanya draft berstatus Draft yang bisa dibuang.');
}

// Read model

const ledgerMatchInput = (r: { id: string; rowDate: Date; amount: Prisma.Decimal; direction: string; description: string }) =>
  ({ key: r.id, day: dayString(r.rowDate), amount: r.amount.toString(), direction: r.direction as Direction, description: r.description });

export async function getCashBookDraftDetail(db: Tx | typeof import('../lib/prisma').prisma, id: string) {
  const draft = await db.cashBookDraft.findUnique({ where: { id }, include: { rows: { orderBy: { idx: 'asc' } } } });
  if (!draft) return null;
  const ackUserIds = [...new Set(draft.rows.map((r) => r.duplicateAckBy).filter((u): u is string => !!u))];
  const employeeRefs = await loadEmployeeRefs(db, draft.rows.map((r) => r.employeeId), draft.rows.map((r) => r.paymentRequestId));
  const needsEmployee = (r: (typeof draft.rows)[number]): boolean => isAdvanceRow(r) && !r.employeeId && !r.journalEntryId && !r.skip;
  const candidates = draft.rows.some(needsEmployee) ? await db.user.findMany({ where: PEOPLE_ONLY, select: { id: true, fullName: true } }) : [];
  const [cash, creator, ackUsers, attachments, similarPosted] = await Promise.all([
    db.account.findUnique({ where: { id: draft.cashAccountId }, select: { id: true, accountNumber: true, name: true } }),
    db.user.findUnique({ where: { id: draft.createdById }, select: { id: true, fullName: true } }),
    ackUserIds.length ? db.user.findMany({ where: { id: { in: ackUserIds } }, select: { id: true, fullName: true } }) : [],
    rowAttachments(db, draft.rows),
    (EDITABLE_STATUSES as readonly string[]).includes(draft.status) ? loadSimilarPosted(db, draft.cashAccountId, draft.rows.map(ledgerMatchInput), id) : new Map<string, string>(),
  ]);
  const ackNames = new Map(ackUsers.map((u) => [u.id, u.fullName]));
  const journalIds = draft.rows.map((r) => r.journalEntryId).filter((j): j is string => !!j);
  const journals = journalIds.length
    ? await db.journalEntry.findMany({ where: { id: { in: journalIds } }, select: { id: true, entryNumber: true } })
    : [];
  const jMap = new Map(journals.map((j) => [j.id, j.entryNumber]));
  const rows = draft.rows.map((r) => ({
    id: r.id,
    idx: r.idx,
    rowDate: dayString(r.rowDate),
    description: r.description,
    amount: Number(r.amount),
    direction: r.direction,
    txnType: r.txnType,
    accountId: r.accountId,
    accountCode: r.accountCode,
    accountLabel: r.accountLabel,
    confidence: Number(r.confidence),
    needsReview: r.needsReview,
    reason: r.reason,
    isDuplicate: !!r.reason && r.reason.includes(DUPLICATE_REASON),
    duplicateOf: duplicateDraftIn(r.reason),
    duplicateRef: r.duplicateRef,
    // Same day, amount and side as a row posted from another draft, another description: a hint, never a refusal.
    similarPosted: r.journalEntryId || r.duplicateRef ? null : similarPosted.get(r.id) ?? null,
    duplicateAckAt: r.duplicateAckAt,
    duplicateAckByName: r.duplicateAckBy ? ackNames.get(r.duplicateAckBy) ?? null : null,
    employeeId: r.employeeId,
    employeeName: r.employeeId ? employeeRefs.employees.get(r.employeeId) ?? null : null,
    // From the name in the description; whoever reviews the row still has to choose it.
    suggestedEmployee: needsEmployee(r) ? suggestEmployee(r.description, candidates) : null,
    paymentRequestId: r.paymentRequestId,
    paymentRequestNumber: r.paymentRequestId ? employeeRefs.requests.get(r.paymentRequestId)?.number ?? null : null,
    skip: r.skip,
    userEdited: r.userEdited,
    journalEntryId: r.journalEntryId,
    journalNumber: r.journalEntryId ? jMap.get(r.journalEntryId) ?? null : null,
    postedAt: r.postedAt,
    error: r.error,
  }));
  const pending = rows.filter((r) => !r.skip && !r.journalEntryId);
  const { rows: _omit, ...head } = draft;
  return {
    ...head,
    openingBalance: draft.openingBalance === null ? null : Number(draft.openingBalance),
    closingBalance: draft.closingBalance === null ? null : Number(draft.closingBalance),
    entryDate: dayString(draft.entryDate),
    cashAccount: cash,
    createdBy: creator,
    rows,
    attachments,
    totals: computeTotals(rows),
    needsReviewCount: pending.filter((r) => r.needsReview).length,
    duplicateCount: pending.filter((r) => r.isDuplicate).length,
    ledgerDuplicateCount: pending.filter((r) => r.duplicateRef && !r.duplicateAckAt).length,
    balance: balanceCheck(draft.openingBalance?.toString() ?? null, draft.closingBalance?.toString() ?? null, rows),
  };
}
