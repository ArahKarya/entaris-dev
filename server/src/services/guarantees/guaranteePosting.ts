// Project guarantee postings (Uang Jaminan, E8-R7, plan step 10 PR-10.J1), through postJournal as
// SYSTEM_DOC:
//   deposit    DR PROJECT_GUARANTEE (1.8) / CR cash or bank                         JV-UJ-YYYYMM-NNNN
//   settlement DR cash or bank (returned) + DR expense (forfeited) [+ DR ROUNDING_ACCOUNT]
//              / CR the account holding the balance now                             JV-YYYYMM-NNNN
// A settlement is dated no earlier than the deposit and the last active settlement, never takes more
// than the remainder (no tolerance), and the guarantee is Selesai only when nothing remains.
// The deposit account is stored on the guarantee; after a role move the settlement credits the account
// the balance was reclassed to (guaranteeAsOf.ts), a void always reverses its own journal lines.
//
// No journal line carries a party: a party belongs only on receivable, payable and deposit accounts
// (services/ledger/partyRules.ts); the guarantee row links the party.
//
// Lock order: role moves (settlement and cancels, holdRemaps) -> guarantee row -> fiscal year ->
// document number -> accounts (postJournal).

import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { businessDay, assertPeriodOpen } from '../../utils/periodGuard';
import { claimCancel, type CancelTrail } from '../../utils/cancelClaim';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import { voidJournalByIdInTx } from '../../utils/journalCancel';
import type { JournalLineInput } from '../../utils/journalLineRules';
import type { CreateProjectGuaranteeSchema, SettleProjectGuaranteeSchema } from '../../utils/schemas';
import { roundingAccount } from '../arAdjustment';
import { DOCUMENT_RULE } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { postJournal } from '../ledger/postJournal';
import type { GuaranteeStatus } from '../projectGuaranteeList';
import { cashAccountNotMappedError, mappedAccount, systemAccounts } from '../systemAccounts';
import { holdRemaps } from '../systemAccountRemap';
import { guaranteeHoldingAccount, unknownGuaranteeAccountError } from './guaranteeAsOf';

type Tx = Prisma.TransactionClient;
export type CreateGuaranteeInput = z.infer<typeof CreateProjectGuaranteeSchema>;
export type SettleGuaranteeInput = z.infer<typeof SettleProjectGuaranteeSchema>;

/** Largest remainder (Rp) roundRemainder may take to ROUNDING_ACCOUNT (plan step 10 open question #13). */
export const GUARANTEE_ROUNDING_LIMIT = new Decimal(1);

/** Error code: the settlement is dated before the deposit. */
export const GUARANTEE_DATE_BEFORE_DEPOSIT = 'GUARANTEE_DATE_BEFORE_DEPOSIT';
/** Error code: the settlement is dated before the last active settlement. */
export const GUARANTEE_DATE_BEFORE_LAST = 'GUARANTEE_DATE_BEFORE_LAST';
/** Error code: the settlement of a guarantee registered without a journal is dated before it counts. */
export const GUARANTEE_DATE_BEFORE_OPENING = 'GUARANTEE_DATE_BEFORE_OPENING';
/** Error code: returned + forfeited is more than the remainder. */
export const GUARANTEE_OVER_SETTLED = 'GUARANTEE_OVER_SETTLED';
/** Error code: roundRemainder with more than GUARANTEE_ROUNDING_LIMIT left. */
export const GUARANTEE_ROUNDING_TOO_LARGE = 'GUARANTEE_ROUNDING_TOO_LARGE';

const ZERO = new Decimal(0);
const dec = (v: Prisma.Decimal | Decimal.Value) => new Decimal(v.toString());
/** A document day as stored: UTC midnight. */
export const dateOf = (day: string) => new Date(`${day}T00:00:00.000Z`);

/** Returned + forfeited over settlements; pass the active ones. */
export function sumSettled(settlements: ReadonlyArray<{ returnAmount: Prisma.Decimal; forfeitAmount: Prisma.Decimal }>): Decimal {
  return settlements.reduce((sum, s) => sum.plus(dec(s.returnAmount)).plus(dec(s.forfeitAmount)), ZERO);
}

/** An existing account mapped to CASH by id, else `notFound` or CASH_ACCOUNT_NOT_MAPPED. */
async function cashAccount(tx: Tx, accountId: string, notFound: string): Promise<string> {
  const account = await tx.account.findUnique({ where: { id: accountId } });
  if (!account) throw new BusinessError(notFound);
  if (!(await systemAccounts.isCashAccountId(account.id, tx))) throw cashAccountNotMappedError(account);
  return account.id;
}

/** The active party the guarantee was paid to. */
export async function activeParty(tx: Tx, partyId: string) {
  const party = await tx.party.findUnique({ where: { id: partyId } });
  if (!party) throw new BusinessError('Data pihak tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Pihak sudah tidak aktif.');
  return party;
}

/** Deposits a guarantee: the document and its journal. Caller owns the transaction. */
export async function createGuaranteeInTx(tx: Tx, input: CreateGuaranteeInput, userId: string, now: Date = new Date()) {
  const date = dateOf(input.date);
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'uang jaminan');
  if (!input.accountId) throw new BusinessError('Akun sumber dana wajib dipilih.');
  const cashId = await cashAccount(tx, input.accountId, 'Akun kas/bank tidak ditemukan.');
  const party = await activeParty(tx, input.partyId);

  const guaranteeAccount = await mappedAccount(tx, 'PROJECT_GUARANTEE');
  const id = randomUUID();
  const guaranteeNumber = await generateDocumentNumber(tx, 'UJ', date, fiscalYear.id);
  const amount = dec(input.amount).toFixed(2);
  const narration = `Setor Uang Jaminan: ${guaranteeNumber} - ${input.projectName} (${party.name})`;

  const { journal } = await postJournal(tx, {
    date,
    narration,
    lines: [
      { accountId: guaranteeAccount.id, debit: amount, description: narration },
      { accountId: cashId, credit: amount, description: narration },
    ],
    sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.guarantee(id), entryNumber: `JV-${guaranteeNumber}`,
    createdBy: userId, accountRule: DOCUMENT_RULE, partyRule: 'strict', expectFiscalYearId: fiscalYear.id, now,
  });

  return tx.projectGuarantee.create({
    data: {
      id, guaranteeNumber, date,
      partyId: party.id,
      guaranteeType: input.guaranteeType,
      projectName: input.projectName,
      referenceNo: input.referenceNo || null,
      amount,
      accountId: cashId,
      guaranteeAccountId: guaranteeAccount.id,
      expectedReturnDate: input.expectedReturnDate ? dateOf(input.expectedReturnDate) : null,
      notes: input.notes || null,
      status: 'Disetor' satisfies GuaranteeStatus,
      journalEntryId: journal.id,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: now,
    },
    include: { party: { select: { id: true, name: true } } },
  });
}

/**
 * Refuses a settlement day before the deposit, before the last active settlement, or before the day a
 * guarantee registered without a journal starts to count.
 */
function assertSettlementDay(day: string, guarantee: { date: Date; openingAsOf: Date | null }, settlements: ReadonlyArray<{ date: Date }>): void {
  const openingDay = guarantee.openingAsOf ? businessDay(guarantee.openingAsOf) : null;
  if (openingDay !== null && day < openingDay) {
    throw new BusinessError(`Tanggal penyelesaian ${day} sebelum jaminan ini mulai dihitung di buku besar (${openingDay}).`, GUARANTEE_DATE_BEFORE_OPENING);
  }
  const depositDay = businessDay(guarantee.date);
  if (day < depositDay) {
    throw new BusinessError(`Tanggal penyelesaian ${day} sebelum tanggal setor jaminan (${depositDay}).`, GUARANTEE_DATE_BEFORE_DEPOSIT);
  }
  const lastDay = settlements.map((s) => businessDay(s.date)).reduce((a, b) => (a > b ? a : b), depositDay);
  if (day < lastDay) {
    throw new BusinessError(`Tanggal penyelesaian ${day} sebelum penyelesaian terakhir jaminan ini (${lastDay}).`, GUARANTEE_DATE_BEFORE_LAST);
  }
}

/** The small remainder the settlement writes off: 0 unless asked for, refused above the limit. */
export function roundedRemainder(left: Decimal, requested: boolean): Decimal {
  if (!requested) return ZERO;
  if (left.gt(GUARANTEE_ROUNDING_LIMIT)) {
    throw new BusinessError(
      `Sisa jaminan Rp ${left.toFixed(2)} melebihi batas pembulatan Rp ${GUARANTEE_ROUNDING_LIMIT.toFixed(2)}. Isi jumlah dikembalikan atau hangus.`,
      GUARANTEE_ROUNDING_TOO_LARGE,
    );
  }
  return left;
}

/** The forfeit account: the chosen detail expense account, default OTHER_EXPENSE. */
async function forfeitAccount(tx: Tx, accountId: string | null | undefined): Promise<string> {
  if (!accountId) return (await mappedAccount(tx, 'OTHER_EXPENSE')).id;
  const account = await tx.account.findUnique({ where: { id: accountId } });
  if (!account) throw new BusinessError('Akun beban tidak ditemukan.');
  if (account.rootType !== 'EXPENSE') throw new BusinessError('Akun hangus harus akun beban (EXPENSE).');
  if (account.isGroup) throw new BusinessError('Akun beban tidak boleh akun grup.');
  return account.id;
}

/**
 * Settles a guarantee, partly or in full: money returned and/or forfeited, and with `roundRemainder`
 * a remainder of at most GUARANTEE_ROUNDING_LIMIT to ROUNDING_ACCOUNT, all in one journal. The
 * rounded amount is stored in the settlement's forfeitAmount (there is no column of its own), so
 * amount - settlements stays the remainder; its account is forfeitAccountId when nothing was
 * forfeited. The credit goes to the account that holds the guarantee's balance now: the stored one,
 * followed over the reclass journals of later role moves, not the mapping of today.
 * Caller owns the transaction.
 */
export async function settleGuaranteeInTx(tx: Tx, guaranteeId: string, input: SettleGuaranteeInput, userId: string, now: Date = new Date()) {
  await holdRemaps(tx);
  await tx.$queryRaw`SELECT id FROM project_guarantees WHERE id = ${guaranteeId} FOR UPDATE`;
  const guarantee = await tx.projectGuarantee.findUnique({
    where: { id: guaranteeId },
    include: { party: { select: { name: true } }, settlements: { where: { isCancelled: false } } },
  });
  if (!guarantee) throw new BusinessError('Uang jaminan tidak ditemukan.');
  if (guarantee.status !== 'Disetor') {
    throw new BusinessError(`Uang jaminan berstatus ${guarantee.status}, tidak bisa di-settle.`);
  }

  assertSettlementDay(input.date, guarantee, guarantee.settlements);
  const date = dateOf(input.date);
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'uang jaminan');

  const returned = dec(input.returnAmount);
  const forfeited = dec(input.forfeitAmount);
  const remaining = dec(guarantee.amount).minus(sumSettled(guarantee.settlements));
  const requested = returned.plus(forfeited);
  if (requested.gt(remaining)) {
    throw new BusinessError(
      `Jumlah penyelesaian (${requested.toFixed(2)}) melebihi sisa jaminan (${remaining.toFixed(2)}).`,
      GUARANTEE_OVER_SETTLED,
    );
  }
  const rounded = roundedRemainder(remaining.minus(requested), input.roundRemainder ?? false);
  const total = requested.plus(rounded);

  const returnAccountId = returned.gt(0) ? await cashAccount(tx, input.returnAccountId!, 'Akun kas/bank tujuan tidak ditemukan.') : null;
  const forfeitAccountId = forfeited.gt(0) ? await forfeitAccount(tx, input.expenseAccountId) : null;
  const roundingAccountId = rounded.gt(0) ? (await roundingAccount(tx)).id : null;
  const holdingAccountId = await guaranteeHoldingAccount(tx, guarantee);
  if (holdingAccountId === null) throw unknownGuaranteeAccountError(guarantee.guaranteeNumber);

  const narration = `Settlement Uang Jaminan: ${guarantee.guaranteeNumber} - ${guarantee.projectName} (${guarantee.party.name})`;
  const lines: JournalLineInput[] = [
    ...(returnAccountId ? [{ accountId: returnAccountId, debit: returned.toFixed(2), description: `${narration} (dikembalikan)` }] : []),
    ...(forfeitAccountId ? [{ accountId: forfeitAccountId, debit: forfeited.toFixed(2), description: `${narration} (hangus)` }] : []),
    ...(roundingAccountId ? [{ accountId: roundingAccountId, debit: rounded.toFixed(2), description: `${narration} (pembulatan)` }] : []),
    { accountId: holdingAccountId, credit: total.toFixed(2), description: narration },
  ];

  const id = randomUUID();
  const { journal } = await postJournal(tx, {
    date, narration, lines,
    sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.guaranteeSettlement(id),
    createdBy: userId, accountRule: DOCUMENT_RULE, partyRule: 'strict', expectFiscalYearId: fiscalYear.id, now,
  });
  const settlement = await tx.projectGuaranteeSettlement.create({
    data: {
      id, guaranteeId, date,
      returnAmount: returned.toFixed(2),
      forfeitAmount: forfeited.plus(rounded).toFixed(2),
      returnAccountId,
      forfeitAccountId: forfeitAccountId ?? roundingAccountId,
      journalEntryId: journal.id,
      notes: input.notes || null,
      createdBy: userId,
    },
  });
  const { status, outstanding } = await recomputeGuaranteeStatusInTx(tx, guaranteeId);
  return { settlement, outstanding: outstanding.toNumber(), roundedAmount: rounded.toNumber(), status };
}

/**
 * Sets the status from the active settlements: Selesai when nothing remains, Disetor while anything
 * does. A cancelled deposit keeps Dibatalkan. A guarantee settled a cent over its amount before the
 * tolerance was removed has a negative remainder and stays Selesai: nothing is left to settle.
 * The caller holds the guarantee row lock.
 */
export async function recomputeGuaranteeStatusInTx(tx: Tx, guaranteeId: string): Promise<{ status: string; outstanding: Decimal }> {
  const guarantee = await tx.projectGuarantee.findUniqueOrThrow({
    where: { id: guaranteeId },
    select: { amount: true, status: true, settlements: { where: { isCancelled: false }, select: { returnAmount: true, forfeitAmount: true } } },
  });
  const outstanding = dec(guarantee.amount).minus(sumSettled(guarantee.settlements));
  if (guarantee.status === 'Dibatalkan') return { status: guarantee.status, outstanding };
  const status: GuaranteeStatus = outstanding.gt(0) ? 'Disetor' : 'Selesai';
  if (status !== guarantee.status) await tx.projectGuarantee.update({ where: { id: guaranteeId }, data: { status } });
  return { status, outstanding };
}

/**
 * Cancels a guarantee without active settlements: voids its deposit journal, or only takes it out of the
 * register when it was registered without one. The caller holds the right to cancel and owns the transaction.
 */
export async function cancelGuaranteeInTx(tx: Tx, guaranteeId: string, trail: CancelTrail): Promise<void> {
  // cancelledAt has to order the void and a role move, so it is taken after the wait: the register reads
  // what the move took along.
  await holdRemaps(tx);
  await tx.$queryRaw`SELECT id FROM project_guarantees WHERE id = ${guaranteeId} FOR UPDATE`;

  const guarantee = await tx.projectGuarantee.findUnique({
    where: { id: guaranteeId },
    include: { settlements: { where: { isCancelled: false } } },
  });
  if (!guarantee) throw new BusinessError('Uang jaminan tidak ditemukan.');
  if (guarantee.status === 'Dibatalkan') throw new BusinessError('Uang jaminan sudah dibatalkan.');
  await claimCancel(tx.projectGuarantee, guaranteeId, { status: 'Dibatalkan', cancelledAt: new Date(), ...trail });
  if (guarantee.settlements.length > 0) {
    throw new BusinessError('Sudah ada penyelesaian aktif. Batalkan penyelesaian terlebih dahulu.');
  }
  // Without a journal only the register changes: the year must be open, the monthly lock does not apply.
  await assertPeriodOpen(tx, { fiscalYearId: guarantee.fiscalYearId, date: guarantee.date }, 'uang jaminan', { ignoreLock: guarantee.isOpening });

  if (guarantee.journalEntryId) await voidJournalByIdInTx(tx, guarantee.journalEntryId, 'uang jaminan', trail);
}
