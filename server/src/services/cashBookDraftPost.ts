/**
 * Posting a Draft Buku Kas: ONE balanced journal per non-skipped row (DR/CR decided by
 * utils/cashBookRules.ts), all inside one transaction per draft. The draft is claimed
 * atomically (row lock via updateMany + status guard) so a double post is impossible.
 * Human corrections are learned (pattern → account) after the journals are written.
 * Cash book lines are user input, so the counter account follows cashBookRule (E7-R7, owner decision
 * #28): control and register accounts and the inventory account group are never allowed, whatever the
 * poster's rights (receivables, payables, deposits, stock and guarantees have their own modules); tax
 * accounts need journal.control. An uang_muka or terima_kasbon row does not use the account stored on
 * it: it posts to the EMPLOYEE_ADVANCE account of the moment, so a draft made before the role moved
 * does not reach the old account (plan step 10 §2.9). A row that breaks it fails on its own (with `partial`, the other rows are still posted).
 * An advance row also needs its employee, and a return may not exceed that employee's remaining cash
 * book advance (E8-R11, cashBookEmployee.ts).
 * A row that matches an active ledger entry (E7-R8, cashBookLedgerMatch.ts) fails the same way with
 * CASH_BOOK_LEDGER_DUPLICATE until a user confirms it for that match.
 * The files attached to a row move to its journal (cashBookAttachments.ts).
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { PERIOD_BUSY } from '../utils/periodGuard';
import { buildRowJournalLines, descriptionPattern, isTxnType, type JournalLineDraft } from '../utils/cashBookRules';
import { moveRowAttachmentsInTx } from './cashBookAttachments';
import { assertCashAccount, postJournalInTx, resolveAdvanceAccountId } from './paymentRequestService';
import {
  cashBookJournalRule, cashBookRule, EMPLOYEE_REGISTER_RULE, employeeRegisterLineRules, findAccountProblems, type AccountProblem,
} from './ledger/accountGuard';
import { ACCOUNT_MAPPING_MISSING } from '../types/systemAccounts';
import { EDITABLE_STATUSES, RowErrorsError, dayString } from './cashBookDraft';
import { checkAdvanceRows, isAdvanceRow } from './cashBookEmployee';
import { CASH_BOOK_LEDGER_DUPLICATE, isLedgerDuplicateAcked, loadLedgerMatches, withLedgerDuplicateReason } from './cashBookLedgerMatch';
import type { Direction } from '../utils/cashBookRules';

type Tx = Prisma.TransactionClient;

export interface PostFailure {
  idx: number;
  error: string;
  /** Set for account problems (ACCOUNT_CONTROL, ACCOUNT_GROUP, ...), CASH_BOOK_LEDGER_DUPLICATE and the employee problems of an advance row. */
  code?: string;
  /** CASH_BOOK_LEDGER_DUPLICATE: the ledger entries the row matched (stored on the row, confirmation cleared). */
  duplicateRef?: string;
}

export interface PostResult {
  draftId: string;
  draftNumber: string;
  status: 'Posted' | 'PartiallyPosted';
  postedCount: number;
  failed: PostFailure[];
  journals: Array<{ rowIdx: number; journalEntryId: string; entryNumber: string }>;
  learned: number;
  totalAmount: number;
}

class PostBlockedError extends BusinessError {
  constructor(public readonly failed: PostFailure[]) {
    super(`Posting dibatalkan: ${failed.length} baris bermasalah.`);
    this.name = 'PostBlockedError';
  }
}

const TX_OPTIONS = { timeout: 120_000, maxWait: 15_000 } as const;
const fmt = (f: PostFailure): string => `Baris ${f.idx}: ${f.error}`;

/** Upsert pattern → account for rows whose account the human chose/confirmed. Returns the number of maps touched. */
async function learnFromRows(
  tx: Tx,
  rows: ReadonlyArray<{ description: string; txnType: string; accountId: string | null; userEdited: boolean }>,
  userId: string,
): Promise<number> {
  let touched = 0;
  for (const r of rows) {
    if (!r.userEdited || !r.accountId || !isTxnType(r.txnType) || isAdvanceRow(r)) continue;
    const pattern = descriptionPattern(r.description);
    if (!pattern) continue;
    const existing = await tx.cashBookLearnedMap.findUnique({ where: { pattern_txnType: { pattern, txnType: r.txnType } } });
    if (!existing) {
      await tx.cashBookLearnedMap.create({ data: { pattern, txnType: r.txnType, accountId: r.accountId, hits: 1, updatedBy: userId } });
    } else if (existing.accountId === r.accountId) {
      await tx.cashBookLearnedMap.update({ where: { id: existing.id }, data: { hits: { increment: 1 }, updatedBy: userId } });
    } else {
      // The human chose a different account than what was learned: the newest correction wins, confidence restarts.
      await tx.cashBookLearnedMap.update({ where: { id: existing.id }, data: { accountId: r.accountId, hits: 1, updatedBy: userId } });
    }
    touched += 1;
  }
  return touched;
}

interface AdvanceAccount {
  /** The EMPLOYEE_ADVANCE account now, with the code and label a row stores; null while it is not mapped. */
  account: { accountId: string; accountCode: string; accountLabel: string } | null;
  /** Why the advance rows cannot post. */
  problem?: AccountProblem;
}

const ADVANCE_NOT_MAPPED: AccountProblem = {
  code: ACCOUNT_MAPPING_MISSING,
  message: 'Akun sistem "Uang Muka Karyawan" belum dipetakan (Pengaturan > Akun Sistem).',
};

/** The account the advance rows of this post go to. */
async function loadAdvanceAccount(tx: Tx): Promise<AdvanceAccount> {
  const accountId = await resolveAdvanceAccountId(tx);
  const acc = accountId ? await tx.account.findUnique({ where: { id: accountId }, select: { accountNumber: true, name: true } }) : null;
  if (!accountId || !acc) return { account: null, problem: ADVANCE_NOT_MAPPED };
  const problem = (await findAccountProblems(tx, [accountId], EMPLOYEE_REGISTER_RULE)).get(accountId);
  return { account: { accountId, accountCode: acc.accountNumber, accountLabel: `${acc.accountNumber} ${acc.name}` }, problem };
}

interface PostOptions {
  partial: boolean;
  /** The poster holds journal.control (for an approved AIRA request: the requester). */
  canControl: boolean;
}

async function postInTx(tx: Tx, id: string, userId: string, { partial, canControl }: PostOptions): Promise<PostResult> {
  // Atomic claim: the UPDATE takes the row lock; a concurrent post waits, then fails the status guard.
  const claim = await tx.cashBookDraft.updateMany({ where: { id, status: { in: [...EDITABLE_STATUSES] } }, data: { lastError: null } });
  if (claim.count === 0) {
    const exists = await tx.cashBookDraft.findUnique({ where: { id }, select: { status: true } });
    if (!exists) throw new BusinessError('Draft buku kas tidak ditemukan.');
    throw new BusinessError('Draft sudah diposting atau tidak lagi bisa diposting.');
  }
  const draft = await tx.cashBookDraft.findUniqueOrThrow({ where: { id }, include: { rows: { orderBy: { idx: 'asc' } } } });
  await assertCashAccount(tx, draft.cashAccountId);

  const todo = draft.rows.filter((r) => !r.skip && !r.journalEntryId);
  const alreadyPosted = draft.rows.some((r) => !!r.journalEntryId);
  if (todo.length === 0) {
    if (!alreadyPosted) throw new BusinessError('Tidak ada baris untuk diposting (semua baris dilewati).');
    await tx.cashBookDraft.update({ where: { id }, data: { status: 'Posted', postedAt: new Date(), postedById: userId, lastError: null } });
    return { draftId: id, draftNumber: draft.draftNumber, status: 'Posted', postedCount: 0, failed: [], journals: [], learned: 0, totalAmount: 0 };
  }

  const rule = cashBookRule(canControl);
  const picked = todo.filter((r) => !isAdvanceRow(r)).map((r) => r.accountId).filter((a): a is string => !!a);
  const accountProblems = await findAccountProblems(tx, picked, rule);
  const advance: AdvanceAccount = todo.some(isAdvanceRow) ? await loadAdvanceAccount(tx) : { account: null };
  const fyCache = new Map<string, { id: string } | { error: string }>();
  // Checked again at posting: a journal or Payment may have been entered since the draft was made.
  const ledgerMatches = await loadLedgerMatches(
    tx,
    draft.cashAccountId,
    todo.map((r) => ({ key: r.id, day: dayString(r.rowDate), amount: r.amount.toString(), direction: r.direction as Direction, description: r.description })),
    draft.id,
  );

  const failed: PostFailure[] = [];
  const checked: Array<{ row: (typeof todo)[number]; lines: JournalLineDraft[]; narration: string; fiscalYearId: string }> = [];
  for (const stored of todo) {
    const row = isAdvanceRow(stored) && advance.account ? { ...stored, ...advance.account } : stored;
    const narration = `Buku Kas ${draft.draftNumber} #${row.idx}: ${row.description}`.slice(0, 250);
    const problem = isAdvanceRow(row) ? advance.problem : accountProblems.get(row.accountId ?? '');
    if (problem) {
      failed.push({ idx: row.idx, error: problem.message, code: problem.code });
      continue;
    }
    const duplicateRef = ledgerMatches.get(row.id);
    if (duplicateRef && !isLedgerDuplicateAcked(row, duplicateRef)) {
      failed.push({
        idx: row.idx,
        error: `mungkin sudah tercatat di buku besar (${duplicateRef}); konfirmasi dulu bila ini transaksi lain.`,
        code: CASH_BOOK_LEDGER_DUPLICATE,
        duplicateRef,
      });
      continue;
    }
    const built = buildRowJournalLines(row, draft.cashAccountId, narration);
    if (!built.ok) {
      failed.push({ idx: row.idx, error: built.error });
      continue;
    }
    const day = dayString(row.rowDate);
    if (!fyCache.has(day)) {
      try {
        fyCache.set(day, { id: (await getOpenFiscalYear(tx, row.rowDate)).id });
      } catch (err) {
        // PERIOD_BUSY ends a lock wait that aborted the transaction: it cannot be a row error.
        if (!(err instanceof BusinessError) || err.code === PERIOD_BUSY) throw err;
        fyCache.set(day, { error: err.message });
      }
    }
    const fy = fyCache.get(day) as { id: string } | { error: string };
    if ('error' in fy) {
      failed.push({ idx: row.idx, error: `Tanggal ${day}: ${fy.error}` });
      continue;
    }
    checked.push({ row, lines: built.value, narration, fiscalYearId: fy.id });
  }
  const advanceFailures = await checkAdvanceRows(
    tx,
    checked.filter((c) => isAdvanceRow(c.row)).map(({ row }) => ({
      idx: row.idx, day: dayString(row.rowDate), txnType: row.txnType, amount: row.amount.toString(),
      employeeId: row.employeeId, paymentRequestId: row.paymentRequestId,
    })),
  );
  const refusedIdx = new Set(advanceFailures.map((f) => f.idx));
  const valid = checked.filter((c) => !refusedIdx.has(c.row.idx));
  failed.push(...advanceFailures);
  failed.sort((a, b) => a.idx - b.idx);
  if (failed.length > 0 && (!partial || valid.length === 0)) throw new PostBlockedError(failed);

  const now = new Date();
  const journalRule = cashBookJournalRule(canControl);
  const journals: PostResult['journals'] = [];
  let totalAmount = 0;
  for (const v of valid) {
    const journal = await postJournalInTx(tx, {
      date: v.row.rowDate, narration: v.narration, fiscalYearId: v.fiscalYearId, actorId: userId, now, lines: v.lines,
      sourceType: 'CASH_BOOK', accountRule: journalRule,
      lineRules: isAdvanceRow(v.row) ? employeeRegisterLineRules(v.row.accountId) : undefined,
    });
    const { accountId, accountCode, accountLabel } = v.row;
    await tx.cashBookDraftRow.update({
      where: { id: v.row.id },
      data: { journalEntryId: journal.id, postedAt: now, error: null, ...(isAdvanceRow(v.row) ? { accountId, accountCode, accountLabel } : {}) },
    });
    journals.push({ rowIdx: v.row.idx, journalEntryId: journal.id, entryNumber: journal.entryNumber });
    totalAmount += Number(v.row.amount);
  }
  for (const f of failed) {
    const row = todo.find((r) => r.idx === f.idx);
    if (row) await tx.cashBookDraftRow.update({ where: { id: row.id }, data: { error: f.error, ...duplicateData(f, row) } });
  }
  await moveRowAttachmentsInTx(tx, valid.map((v, i) => ({ rowId: v.row.id, journalEntryId: journals[i].journalEntryId })));
  const learned = await learnFromRows(tx, valid.map((v) => v.row), userId);

  const status = failed.length === 0 ? 'Posted' : 'PartiallyPosted';
  await tx.cashBookDraft.update({
    where: { id },
    data: {
      status,
      postedAt: now,
      postedById: userId,
      lastError: failed.length ? `${failed.length} baris belum diposting: ${failed.slice(0, 3).map(fmt).join(' | ')}` : null,
    },
  });
  return { draftId: id, draftNumber: draft.draftNumber, status, postedCount: valid.length, failed, journals, learned, totalAmount: Math.round(totalAmount * 100) / 100 };
}

/**
 * Post a draft. Default is all-or-nothing (any invalid row aborts, nothing is written except the
 * recorded errors); `partial` posts the valid rows and records per-row errors (PartiallyPosted).
 * `canControl` = the poster holds journal.control; without it rows to tax accounts fail. Rows to
 * control or register accounts or the inventory account group fail either way.
 */
export async function postCashBookDraft(
  db: PrismaClient,
  id: string,
  userId: string,
  opts: { partial?: boolean; canControl?: boolean } = {},
): Promise<PostResult> {
  try {
    return await db.$transaction((tx) => postInTx(tx, id, userId, { partial: !!opts.partial, canControl: !!opts.canControl }), TX_OPTIONS);
  } catch (err) {
    if (err instanceof PostBlockedError) {
      await recordPostErrors(db, id, err.failed);
      const codes = new Set(err.failed.map((f) => f.code));
      const shared = codes.size === 1 ? [...codes][0] : undefined;
      throw new RowErrorsError(err.failed.map(fmt), shared, err.failed);
    }
    throw err;
  }
}

/** Row columns for a ledger-duplicate failure: the new ref, no confirmation, the reason naming it. */
function duplicateData(f: PostFailure, row: { duplicateRef: string | null; reason: string | null }): Prisma.CashBookDraftRowUpdateManyMutationInput {
  if (!f.duplicateRef || f.duplicateRef === row.duplicateRef) return {};
  return {
    duplicateRef: f.duplicateRef,
    duplicateAckBy: null,
    duplicateAckAt: null,
    needsReview: true,
    reason: withLedgerDuplicateReason(row.reason, f.duplicateRef),
  };
}

/** Persist row errors after a rolled-back post so the review UI can show them (best effort). */
async function recordPostErrors(db: PrismaClient, id: string, failed: PostFailure[]): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      // The draft before its rows, the lock order of posting and editing.
      await tx.cashBookDraft.updateMany({
        where: { id, status: { in: [...EDITABLE_STATUSES] } },
        data: { lastError: `Posting gagal: ${failed.slice(0, 3).map(fmt).join(' | ')}` },
      });
      const rows = await tx.cashBookDraftRow.findMany({
        where: { draftId: id, idx: { in: failed.map((f) => f.idx) }, journalEntryId: null },
        select: { idx: true, duplicateRef: true, reason: true },
      });
      const byIdx = new Map(rows.map((r) => [r.idx, r]));
      for (const f of failed) {
        const row = byIdx.get(f.idx);
        if (!row) continue;
        await tx.cashBookDraftRow.updateMany({ where: { draftId: id, idx: f.idx, journalEntryId: null }, data: { error: f.error, ...duplicateData(f, row) } });
      }
    });
  } catch (err) {
    logger.warn({ err, draftId: id }, 'Gagal mencatat error posting draft buku kas');
  }
}
