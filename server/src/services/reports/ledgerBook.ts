// Ledger detail and ledger book (E2-R17, G-46, G-47, G-68): every figure from the active ledger rows
// through the one ledger query module. Each account starts from its balance before the range
// (opening), its lines come in pages of (date, created_at, id) with a running balance in Decimal, and
// a page that does not hold every line says so (truncated + nextCursor) instead of a silent take.
// The book lists every account with an opening balance or a line in the range, group and inactive
// accounts included and flagged (legacy postings on group '5'), in account-number pages.
import type { Prisma, RootType } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import {
  LEDGER_CURSOR_INVALID,
  LEDGER_PAGE_MAX,
  accountTrial,
  ledgerFirstPages,
  ledgerLines,
  type DayRange,
  type LedgerPage,
} from '../ledger/ledgerQueries';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account'>;

export const LEDGER_LIMIT_INVALID = 'LEDGER_LIMIT_INVALID';

/** Lines per ledger-detail page unless `limit` says otherwise. */
export const LEDGER_DETAIL_LIMIT = 500;
/** Accounts per ledger-book page, and the most a caller may ask for. */
export const LEDGER_BOOK_ACCOUNT_LIMIT = 50;
export const LEDGER_BOOK_ACCOUNT_MAX = 200;
/** Lines per account on a ledger-book page; the rest through ledger-detail with the account's nextCursor. */
export const LEDGER_BOOK_LINE_LIMIT = 200;
export const LEDGER_BOOK_LINE_MAX = 500;

/**
 * A page size query param: absent or blank -> `fallback`; otherwise a whole number 1..max, else
 * LEDGER_LIMIT_INVALID (400).
 */
export function parsePageLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const text = typeof value === 'string' ? value.trim() : '';
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new BusinessError(`Ukuran halaman buku besar harus bilangan bulat 1 sampai ${max}.`, LEDGER_LIMIT_INVALID);
  }
  return n;
}

const CURSOR_MESSAGE = 'Penanda halaman buku besar tidak valid; muat ulang dari halaman pertama.';

/** A cursor query param: absent or blank -> null; anything but one string -> LEDGER_CURSOR_INVALID. */
export function cursorParam(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new BusinessError(CURSOR_MESSAGE, LEDGER_CURSOR_INVALID);
  return value;
}

interface AccountPosition {
  accountNumber: string;
  id: string;
}

const NUMERIC = /^\d+$/;

/**
 * Total order of the book: account number segment by segment ("1.4.2" < "1.4.10", a shorter prefix
 * first), numeric segments before text ones, text compared as text, then the id. compareAccountNumber
 * answers NaN for a text segment, which a cursor cannot page over.
 */
export function compareBookOrder(a: AccountPosition, b: AccountPosition): number {
  const pa = a.accountNumber.split('.');
  const pb = b.accountNumber.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xn = NUMERIC.test(x);
    const yn = NUMERIC.test(y);
    if (xn && yn && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export function encodeAccountCursor(p: AccountPosition): string {
  return Buffer.from(JSON.stringify([p.accountNumber, p.id])).toString('base64url');
}

export function decodeAccountCursor(cursor: string): AccountPosition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new BusinessError(CURSOR_MESSAGE, LEDGER_CURSOR_INVALID);
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || !parsed.every((v) => typeof v === 'string' && v !== '')) {
    throw new BusinessError(CURSOR_MESSAGE, LEDGER_CURSOR_INVALID);
  }
  const [accountNumber, id] = parsed as [string, string];
  return { accountNumber, id };
}

interface BookAccount {
  id: string;
  name: string;
  accountNumber: string;
  rootType: RootType;
  isGroup: boolean;
  isActive: boolean;
}

const ACCOUNT_SELECT = { id: true, name: true, accountNumber: true, rootType: true, isGroup: true, isActive: true } as const;

/** One line as the routes answer it; money as numbers only here, at serialisation. */
export interface LedgerEntryOut {
  id: string;
  date: Date;
  day: string;
  debit: number;
  credit: number;
  description: string | null;
  referenceType: string;
  referenceId: string;
  partyId: string | null;
  partyName: string | null;
  entryNumber: string | null;
  sourceType: string | null;
  /** Balance after this line, from the range opening (signed on the account's normal side). */
  runningBalance: number;
}

/**
 * An account's page. Legacy fields keep their names: openingBalance (before startDate), entries,
 * totalDebit / totalCredit and closingBalance, which cover the WHOLE range even when the page is
 * truncated. pageOpeningBalance is the running balance before this page's first line.
 */
export interface AccountLedgerOut {
  accountId: string;
  accountNumber: string;
  accountName: string;
  rootType: RootType;
  isGroup: boolean;
  isActive: boolean;
  openingBalance: number;
  pageOpeningBalance: number;
  entries: LedgerEntryOut[];
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
  truncated: boolean;
  nextCursor: string | null;
}

function serialise(account: BookAccount, page: LedgerPage): AccountLedgerOut {
  return {
    accountId: account.id,
    accountNumber: account.accountNumber,
    accountName: account.name,
    rootType: account.rootType,
    isGroup: account.isGroup,
    isActive: account.isActive,
    openingBalance: page.opening.toNumber(),
    pageOpeningBalance: page.pageOpening.toNumber(),
    entries: page.lines.map((l) => ({
      id: l.id,
      date: l.date,
      day: l.day,
      debit: l.debit.toNumber(),
      credit: l.credit.toNumber(),
      description: l.description,
      referenceType: l.referenceType,
      referenceId: l.referenceId,
      partyId: l.partyId,
      partyName: l.partyName,
      entryNumber: l.entryNumber,
      sourceType: l.sourceType,
      runningBalance: l.balance.toNumber(),
    })),
    totalDebit: page.debit.toNumber(),
    totalCredit: page.credit.toNumber(),
    closingBalance: page.closing.toNumber(),
    truncated: page.truncated,
    nextCursor: page.nextCursor,
  };
}

/** One account's ledger page over the range, or null when the account does not exist. */
export async function computeLedgerDetail(
  db: Db,
  accountId: string,
  range: DayRange,
  page: { cursor: string | null; limit: number },
): Promise<AccountLedgerOut | null> {
  const account = await db.account.findUnique({ where: { id: accountId }, select: ACCOUNT_SELECT });
  if (!account) return null;
  return serialise(account, await ledgerLines(db, account, range, page));
}

export interface LedgerBookOut {
  accounts: AccountLedgerOut[];
  /** More accounts follow; pass nextAccountCursor as accountCursor for the next page. */
  truncated: boolean;
  nextAccountCursor: string | null;
}

/** Every account the book lists over the range, in book order, with its opening and range totals. */
export async function ledgerBookAccounts(db: Db, range: DayRange) {
  const trial = await accountTrial(db, range);
  const listed = [...trial]
    .filter(([, t]) => !t.opening.balance.isZero() || !t.debit.isZero() || !t.credit.isZero())
    .map(([id]) => id);
  const accounts = (await db.account.findMany({ where: { id: { in: listed } }, select: ACCOUNT_SELECT })).sort(compareBookOrder);
  return { trial, accounts };
}

/**
 * The ledger book over the range: the accounts with an opening balance or a line in the range, in
 * account-number order, `accountLimit` per page, each with its first `lineLimit` lines. Three
 * statements whatever the page size: the trial (opening and range totals of every account), the
 * account rows, and the first lines of the page's accounts. The caller runs them in one RepeatableRead
 * transaction so the lines and the trial totals read the same snapshot.
 */
export async function computeLedgerBook(
  db: Db,
  range: DayRange,
  page: { accountCursor: string | null; accountLimit: number; lineLimit: number },
): Promise<LedgerBookOut> {
  const after = page.accountCursor ? decodeAccountCursor(page.accountCursor) : null;
  const { trial, accounts: listed } = await ledgerBookAccounts(db, range);
  const accounts = listed.filter((a) => !after || compareBookOrder(a, after) > 0);
  const onPage = accounts.slice(0, page.accountLimit);
  const pageTrial = new Map(onPage.flatMap((a) => {
    const t = trial.get(a.id);
    return t ? [[a.id, t] as const] : [];
  }));
  const pages = await ledgerFirstPages(db, range, pageTrial, Math.min(page.lineLimit, LEDGER_PAGE_MAX));
  const out = onPage.flatMap((account) => {
    const p = pages.get(account.id);
    return p ? [serialise(account, p)] : [];
  });
  const truncated = accounts.length > onPage.length;
  const last = onPage[onPage.length - 1];
  return { accounts: out, truncated, nextAccountCursor: truncated && last ? encodeAccountCursor(last) : null };
}
