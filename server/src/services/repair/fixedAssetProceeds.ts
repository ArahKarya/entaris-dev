// The sale money of an old disposal (step 12, number 36). It must end up in the books once: either the accountant
// names the journal that booked it then, and no cash line is posted, or it never was booked, and no journal
// around the sale may look like it. Every sale needs a proof.
import Decimal from 'decimal.js';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { CATCH_UP_GAIN_LOSS_RULE, DISPOSAL_PROCEEDS_RULE, assertPostableAccount } from '../ledger/accountGuard';
import { NotReady, bookedAnswer, type AssetAnswers } from './fixedAssetAnswers';
import type { Tx } from './repairPlan';

/** Money that arrived this many days before or after the sale may be the same money. */
const DAYS_BEFORE = 7;
const DAYS_AFTER = 60;

/** The credit line of the journal that booked the money. */
export interface BookedProceeds {
  entryNumber: string;
  accountId: string;
  accountNumber: string;
  rootType: string;
  /** What other disposals, caught up before, left of the credit. */
  left: Decimal;
  fiscalYear: string;
  yearClosed: boolean;
}

export interface Proceeds {
  proceeds: Decimal;
  /** Where money that was never booked goes; null for money booked then, and without any. */
  proceedsAccountId: string | null;
  proceedsAlreadyBooked: boolean;
  booked: BookedProceeds | null;
}

interface Sale { assetId: string; disposedOn: string; amount: Decimal }

const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());
const NONE: Proceeds = { proceeds: new Decimal(0), proceedsAccountId: null, proceedsAlreadyBooked: false, booked: null };

/** Names the credit line in the proof of the asset, so that a later run sees what was taken of it. */
const lineRef = ({ entryNumber, accountNumber }: Pick<BookedProceeds, 'entryNumber' | 'accountNumber'>): string => `(${entryNumber}@${accountNumber})`;

/** What is stored as the proof of the disposal; null without an answer. */
export const proofOf = ({ bank_proof }: Pick<AssetAnswers, 'bank_proof'>, booked: BookedProceeds | null): string | null =>
  [bank_proof, booked && lineRef(booked)].filter(Boolean).join(' ') || null;

/** Cash, a bank or other receivable, or the receivable of a sales invoice. */
async function isMoney(tx: Tx, accountId: string): Promise<boolean> {
  if ((await tx.systemAccountMapping.count({ where: { role: { in: ['CASH', 'AR'] }, accountId } })) > 0) return true;
  return assertPostableAccount(tx, accountId, DISPOSAL_PROCEEDS_RULE).then(() => true, (e: unknown) => { if (e instanceof BusinessError) return false; throw e; });
}

/** What caught-up disposals took of the credit line already. */
async function takenOf(tx: Tx, line: Pick<BookedProceeds, 'entryNumber' | 'accountNumber'>, assetId: string): Promise<Decimal> {
  const { _sum } = await tx.fixedAsset.aggregate({
    where: { id: { not: assetId }, disposalProof: { endsWith: lineRef(line) }, disposalJournalEntry: { status: { not: 'Cancelled' } } },
    _sum: { disposalAmount: true },
  });
  return dec(_sum.disposalAmount ?? 0);
}

async function bookedThen(tx: Tx, { assetId, amount }: Sale, answer: { journal: string; account: string | null }): Promise<BookedProceeds> {
  const invalid = (reason: string): NotReady => new NotReady('answers-invalid', `proceeds booked:${answer.journal}: ${reason}`);
  const price = amount.toFixed(2);
  const journal = await tx.journalEntry.findUnique({
    where: { entryNumber: answer.journal },
    select: {
      id: true, status: true, reversedById: true, reverses: { select: { id: true } }, fiscalYear: { select: { name: true, isClosed: true } },
      items: { select: { accountId: true, debit: true, credit: true, account: { select: { accountNumber: true, rootType: true } } } },
    },
  });
  if (!journal) throw invalid('there is no such journal; name the journal number that received the money');
  if (journal.status !== 'Submitted' || journal.reversedById || journal.reverses) throw invalid('the journal is cancelled or reversed');
  if (await tx.fixedAsset.findFirst({ where: { disposalJournalEntryId: journal.id }, select: { id: true } })) throw invalid('it is the disposal journal of another asset');

  const debits = journal.items.filter((i) => i.debit.greaterThan(0));
  let received = new Decimal(0);
  for (const { accountId, debit } of debits) if (await isMoney(tx, accountId)) received = received.plus(dec(debit));
  if (received.lessThan(amount)) throw invalid(`it debits ${received.toFixed(2)} on cash, bank or receivable accounts, less than the price ${price}`);

  const credits = journal.items.filter((i) => i.credit.greaterThanOrEqualTo(price) && (answer.account === null || i.account.accountNumber === answer.account));
  if (credits.length === 0) throw invalid(`no line${answer.account ? ` on ${answer.account}` : ''} credits the price ${price} or more`);
  if (credits.length > 1) {
    throw new NotReady('answers-needed', `${answer.journal} credits ${price} or more on ${credits.map((c) => c.account.accountNumber).join(' and ')}: answer booked:${answer.journal}@<account>`);
  }
  const [{ accountId, credit, account }] = credits;
  await assertPostableAccount(tx, accountId, CATCH_UP_GAIN_LOSS_RULE);
  const left = dec(credit).minus(await takenOf(tx, { entryNumber: answer.journal, accountNumber: account.accountNumber }, assetId));
  if (left.lessThan(amount)) throw invalid(`other assets took part of it already, ${left.toFixed(2)} is left for the price ${price}`);
  return { entryNumber: answer.journal, accountId, ...account, left, fiscalYear: journal.fiscalYear.name, yearClosed: journal.fiscalYear.isClosed };
}

/** Journals that may have booked the money already; disposals of other assets that were journalled are not among them. */
async function possibleReceipts(tx: Tx, accountId: string, { disposedOn, amount }: Sale, excluded: readonly string[]): Promise<string[]> {
  const found = await tx.journalEntry.findMany({
    where: {
      status: 'Submitted', reversedById: null, reverses: { is: null }, entryNumber: { notIn: [...excluded] },
      date: { gte: startOfBusinessDay(addDays(disposedOn, -DAYS_BEFORE)), lt: startOfBusinessDay(addDays(disposedOn, DAYS_AFTER + 1)) },
      items: { some: { accountId, debit: amount.toFixed(2) } },
    },
    select: { id: true, entryNumber: true }, orderBy: { entryNumber: 'asc' },
  });
  const disposals = await tx.fixedAsset.findMany({ where: { disposalJournalEntryId: { in: found.map((j) => j.id) } }, select: { disposalJournalEntryId: true } });
  const ofDisposals = new Set(disposals.map((a) => a.disposalJournalEntryId));
  return found.filter((j) => !ofDisposals.has(j.id)).map((j) => j.entryNumber);
}

async function receivedNow(tx: Tx, sale: Sale, answer: string): Promise<string> {
  const [number, ...rest] = answer.split(' not:');
  const account = await tx.account.findUnique({ where: { accountNumber: number }, select: { id: true } });
  if (!account) throw new NotReady('answers-invalid', `there is no account ${number}`);
  await assertPostableAccount(tx, account.id, DISPOSAL_PROCEEDS_RULE);
  const excluded = rest.flatMap((list) => list.split(/[,;]/));
  const receipts = await possibleReceipts(tx, account.id, sale, excluded);
  if (receipts.length > 0) {
    throw new NotReady('maybe-booked', `${receipts.join(', ')} debit ${sale.amount.toFixed(2)} on ${number} around the sale: answer booked:<journal> when that is this money,`
      + ` or account:${number} not:${[...excluded, ...receipts].join(',')} when it is not`);
  }
  return account.id;
}

/** The money of the sale as answered; refuses what would count it twice or leave it without a proof. */
export async function proceedsOf(tx: Tx, sale: Sale, a: AssetAnswers): Promise<Proceeds> {
  if (a.proceeds === '' || a.proceeds === 'none') {
    if (a.kind === 'SALE') throw new NotReady('answers-invalid', 'an asset sold without proceeds is SCRAP or LOST');
    return NONE;
  }
  if (sale.amount.isZero()) throw new NotReady('answers-invalid', 'the asset has no disposal amount, so proceeds is none');
  if (!a.bank_proof) throw new NotReady('answers-needed', 'the asset was sold for money: name the bank statement or the receipt in bank_proof');
  const answer = bookedAnswer(a.proceeds);
  if (answer) return { proceeds: sale.amount, proceedsAccountId: null, proceedsAlreadyBooked: true, booked: await bookedThen(tx, sale, answer) };
  const proceedsAccountId = await receivedNow(tx, sale, a.proceeds.slice('account:'.length));
  return { proceeds: sale.amount, proceedsAccountId, proceedsAlreadyBooked: false, booked: null };
}

/** Income of a year closed since then is in retained earnings now; any other credit is still on its account. */
export const settlementAccountId = ({ accountId, rootType, yearClosed }: BookedProceeds, retainedId: string): string =>
  (yearClosed && (rootType === 'REVENUE' || rootType === 'EXPENSE') ? retainedId : accountId);
