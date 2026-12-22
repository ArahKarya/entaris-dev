// The one reader of the project guarantee register as of a date (plan step 10 §2.8, PR-10.J2; E8-R8).
// The list and summary (?asOf=), the health check, the year-end check and step 11 use it.
//
// Per guarantee, as of the end of business day D:
//   - days are JOURNAL days, the days the ledger rows carry;
//   - remaining = amount less the settlements dated <= D. A guarantee or settlement cancelled now counts
//     on no date (a void takes its ledger rows out of every date, like the aging);
//   - a guarantee registered without a journal (isOpening) is out from its deposit date, but the ledger
//     carries it only from openingAsOf: before that day it is listed with comparedToGl = false and left
//     out of the register per account.
//
// The amount stands on the account that holds it on D: the deposit account followed over the reclass
// journals of role moves (services/ledger/roleAccountTrail.ts). A settlement is expected on the account
// that held the balance when it was written, and follows from there: dated before a role move but
// written after it, it credits the new account, and so does the register on the days in between. An
// opening guarantee has no deposit journal: its stored account is the one whose ledger balance covered
// it at the end of openingAsOf (guaranteeOpening.ts), followed over the reclasses dated after that day.
//
// A reclass moves the whole balance of an account. It took along a document that was cancelled later,
// or one dated after D: the ledger then keeps that amount on the new account and misses it on the old
// one. That is `residue`: the known cause of a difference, not part of the register.
import type { Prisma, PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
import type { Day } from '../ledger/ledgerQueries';
import { accountHolding, loadRoleTrail, type PostedOnAccount, type RoleTrail } from '../ledger/roleAccountTrail';
import type { GuaranteeStatus } from '../projectGuaranteeList';

type Db = Prisma.TransactionClient | PrismaClient;

/** Error code: the guarantee has no stored guarantee account, so its balance cannot be located. */
export const GUARANTEE_ACCOUNT_UNKNOWN = 'GUARANTEE_ACCOUNT_UNKNOWN';

const CANCELLED: GuaranteeStatus = 'Dibatalkan';
const ZERO = new Decimal(0);
const dec = (v: Prisma.Decimal | Decimal.Value) => new Decimal(v.toString());

/** One document on the guarantee account: the deposit (or opening) or a settlement. */
interface Posting {
  day: Day;
  /** When its journal was written; the registration for an opening guarantee. */
  writtenAt: Date;
  /** Effect on the guarantee account: a deposit is positive, a settlement negative. */
  amount: Decimal;
  isCancelled: boolean;
  cancelledAt: Date | null;
}

interface SettlementPosting extends Posting {
  id: string;
  returned: Decimal;
  forfeited: Decimal;
}

export interface GuaranteeFacts {
  id: string;
  /** Day the money left: the journal day, or the deposit date of an opening guarantee. */
  outFrom: Day;
  isOpening: boolean;
  guaranteeAccountId: string | null;
  deposit: Posting;
  settlements: SettlementPosting[];
}

const guaranteeSelect = {
  id: true, date: true, amount: true, status: true, isOpening: true, openingAsOf: true,
  guaranteeAccountId: true, journalEntryId: true, createdAt: true, cancelledAt: true,
  settlements: {
    select: {
      id: true, date: true, returnAmount: true, forfeitAmount: true, journalEntryId: true,
      isCancelled: true, cancelledAt: true, createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.ProjectGuaranteeSelect;

type JournalFacts = Map<string, { day: Day; writtenAt: Date }>;

async function loadJournals(db: Db, ids: readonly (string | null)[]): Promise<JournalFacts> {
  const rows = await db.journalEntry.findMany({
    where: { id: { in: [...new Set(ids.filter((id): id is string => id !== null))] } },
    select: { id: true, date: true, createdAt: true },
  });
  return new Map(rows.map((j) => [j.id, { day: businessDay(j.date), writtenAt: j.createdAt }]));
}

/** The guarantees matching `where`, cancelled ones included (they explain what a reclass took along). */
export async function loadGuaranteeFacts(db: Db, where: Prisma.ProjectGuaranteeWhereInput = {}): Promise<GuaranteeFacts[]> {
  const rows = await db.projectGuarantee.findMany({ where, select: guaranteeSelect });
  const journals = await loadJournals(db, rows.flatMap((g) => [g.journalEntryId, ...g.settlements.map((s) => s.journalEntryId)]));
  // Without its journal a document keeps its own date and shows as a difference.
  const when = (doc: { journalEntryId: string | null; date: Date; createdAt: Date }) =>
    journals.get(doc.journalEntryId ?? '') ?? { day: businessDay(doc.date), writtenAt: doc.createdAt };
  return rows.map((g) => {
    const posted = when(g);
    return {
      id: g.id,
      outFrom: posted.day,
      isOpening: g.isOpening,
      guaranteeAccountId: g.guaranteeAccountId,
      deposit: {
        ...posted,
        day: g.isOpening && g.openingAsOf ? businessDay(g.openingAsOf) : posted.day,
        amount: dec(g.amount), isCancelled: g.status === CANCELLED, cancelledAt: g.cancelledAt,
      },
      settlements: g.settlements.map((s) => ({
        ...when(s),
        id: s.id, returned: dec(s.returnAmount), forfeited: dec(s.forfeitAmount),
        amount: dec(s.returnAmount).plus(dec(s.forfeitAmount)).neg(), isCancelled: s.isCancelled, cancelledAt: s.cancelledAt,
      })),
    };
  });
}

/**
 * Where a balance that stood on `accountId` at the end of `openingDay` is now, or on `asOf`. Every
 * reclass dated after that day took it along; an earlier one is already in the balance of that day.
 */
export function openingHolding(trail: RoleTrail, accountId: string, openingDay: Day, asOf?: Day): string {
  return accountHolding(openingTrail(trail, openingDay), fromStart(accountId), asOf);
}

const openingTrail = (trail: RoleTrail, openingDay: Day): RoleTrail => ({ ...trail, steps: trail.steps.filter((s) => s.day > openingDay) });
const fromStart = (accountId: string): PostedOnAccount => ({ accountId, postedAt: new Date(0) });

/** Where the guarantee's own balance started, with the reclasses that can have moved it. */
function startOf(trail: RoleTrail, g: GuaranteeFacts, accountId: string): { trail: RoleTrail; deposit: PostedOnAccount } {
  return g.isOpening
    ? { trail: openingTrail(trail, g.deposit.day), deposit: fromStart(accountId) }
    : { trail, deposit: { accountId, postedAt: g.deposit.writtenAt } };
}

/** The account that held the balance when a settlement was written: the one it had to credit. */
function settledOn(trail: RoleTrail, deposit: PostedOnAccount, writtenAt: Date): PostedOnAccount {
  const before: RoleTrail = { ...trail, steps: trail.steps.filter((s) => s.createdAt < writtenAt) };
  return { accountId: accountHolding(before, deposit), postedAt: writtenAt };
}

interface Share {
  accountId: string;
  amount: Decimal;
}

/** What a reclass moved for a document whose own ledger row is not there on `asOf` (see the header). */
function residueOf(trail: RoleTrail, doc: Posting, posted: PostedOnAccount, asOf: Day | undefined): Share[] {
  if (doc.isCancelled && doc.cancelledAt === null) return [];
  const moved = accountHolding(trail, posted, asOf);
  const left = doc.isCancelled && doc.cancelledAt
    ? accountHolding(trail, { accountId: posted.accountId, postedAt: doc.cancelledAt }, asOf)
    : posted.accountId;
  return moved === left ? [] : [{ accountId: moved, amount: doc.amount }, { accountId: left, amount: doc.amount.neg() }];
}

/** The key of the guarantees without a stored account. */
export const UNKNOWN_ACCOUNT = '';

export interface GuaranteeAccountFigures {
  register: Decimal;
  residue: Decimal;
}

/**
 * The register per account at the end of `asOf`; without a day, everything in it, documents dated later
 * included. An account whose guarantees are all settled stays in the map with 0. Guarantees without a
 * stored account are under UNKNOWN_ACCOUNT.
 */
export function registerPerAccount(
  facts: readonly GuaranteeFacts[], trail: RoleTrail, asOf?: Day,
): Map<string, GuaranteeAccountFigures> {
  const out = new Map<string, GuaranteeAccountFigures>();
  const add = (kind: keyof GuaranteeAccountFigures, { accountId, amount }: Share): void => {
    const before = out.get(accountId) ?? { register: ZERO, residue: ZERO };
    out.set(accountId, { ...before, [kind]: before[kind].plus(amount) });
  };
  for (const g of facts) {
    const start = g.guaranteeAccountId === null ? null : startOf(trail, g, g.guaranteeAccountId);
    const place = (doc: Posting, posted: PostedOnAccount | null): void => {
      const counts = !doc.isCancelled && (asOf === undefined || doc.day <= asOf);
      if (start === null || posted === null) {
        if (counts) add('register', { accountId: UNKNOWN_ACCOUNT, amount: doc.amount });
      } else if (counts) {
        add('register', { accountId: accountHolding(start.trail, posted, asOf), amount: doc.amount });
      } else if (!(g.isOpening && doc === g.deposit)) {
        residueOf(start.trail, doc, posted, asOf).forEach((share) => add('residue', share));
      }
    };
    place(g.deposit, start && start.deposit);
    for (const s of g.settlements) place(s, start && settledOn(start.trail, start.deposit, s.writtenAt));
  }
  return out;
}

/** One guarantee as it stood at the end of a day. */
export interface GuaranteeStanding {
  returned: Decimal;
  forfeited: Decimal;
  outstanding: Decimal;
  status: GuaranteeStatus;
  /** Settlements dated on or before the day, cancelled ones left out. */
  settlementIds: ReadonlySet<string>;
  /** The account the remainder stands on; null when the guarantee has no stored account. */
  holdingAccountId: string | null;
  /** false before openingAsOf: the ledger does not carry the guarantee yet. */
  comparedToGl: boolean;
}

/** Null when the guarantee was not out yet on `asOf`, or is cancelled now. */
export function guaranteeStanding(g: GuaranteeFacts, trail: RoleTrail, asOf: Day): GuaranteeStanding | null {
  if (g.deposit.isCancelled || g.outFrom > asOf) return null;
  const settled = g.settlements.filter((s) => !s.isCancelled && s.day <= asOf);
  const returned = settled.reduce((sum, s) => sum.plus(s.returned), ZERO);
  const forfeited = settled.reduce((sum, s) => sum.plus(s.forfeited), ZERO);
  const outstanding = g.deposit.amount.minus(returned).minus(forfeited);
  const start = g.guaranteeAccountId === null ? null : startOf(trail, g, g.guaranteeAccountId);
  return {
    returned, forfeited, outstanding,
    status: outstanding.gt(0) ? 'Disetor' : 'Selesai',
    settlementIds: new Set(settled.map((s) => s.id)),
    holdingAccountId: start && accountHolding(start.trail, start.deposit, asOf),
    comparedToGl: g.deposit.day <= asOf,
  };
}

/** The account that holds the guarantee's balance now, or null without a stored account. */
export async function guaranteeHoldingAccount(
  db: Db,
  g: { guaranteeAccountId: string | null; journalEntryId: string | null; createdAt: Date; isOpening: boolean; openingAsOf: Date | null },
): Promise<string | null> {
  if (g.guaranteeAccountId === null) return null;
  const trail = await loadRoleTrail(db, 'PROJECT_GUARANTEE');
  if (g.isOpening && g.openingAsOf) return openingHolding(trail, g.guaranteeAccountId, businessDay(g.openingAsOf));
  const journal = g.journalEntryId
    ? await db.journalEntry.findUnique({ where: { id: g.journalEntryId }, select: { createdAt: true } })
    : null;
  return accountHolding(trail, { accountId: g.guaranteeAccountId, postedAt: journal?.createdAt ?? g.createdAt });
}

export const unknownGuaranteeAccountError = (guaranteeNumber: string): BusinessError => new BusinessError(
  `Akun uang jaminan ${guaranteeNumber} tidak tersimpan karena jurnal setornya tidak ditemukan. Betulkan data jaminan ini sebelum settlement.`,
  GUARANTEE_ACCOUNT_UNKNOWN,
);
