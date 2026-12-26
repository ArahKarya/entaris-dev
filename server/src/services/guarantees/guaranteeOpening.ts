// Registering a project guarantee paid before the cut-over date (plan step 10 PR-10.J2, E8-R8, open
// question #13). Its amount is already inside the opening balance of the guarantee account, so nothing
// is posted: the register only names what the ledger holds. The guarantee counts from the cut-over date,
// or from the start of the next open fiscal year when the cut-over year is closed, and is settled like
// any other.
//
// Lock order: role moves (holdRemaps) -> fiscal year -> document number -> guarantee accounts (current
// and former) -> company settings (cut-over date), the order of setOpeningBalanceInTx. The account rows
// make two registrations take turns: neither posts a journal.
//
// checkExistingGuarantee answers what a registration would do without a lock or a write, for the dry run
// of a repair script.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { SYSTEM_ACCOUNT_ROLES, type SystemAccountRole } from '../../types/systemAccounts';
import { addDays, startOfBusinessDay } from '../../utils/businessDate';
import { generateDocumentNumber } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import { FISCAL_YEAR_MISSING, assertPeriodOpen, fiscalYearOn, fiscalYearRange } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { accountBalancesAsOf, accountMovements, type Day } from '../ledger/ledgerQueries';
import { earliestOpenYearStart, OPENING_DATE_MISMATCH, peekCutoverDate, resolveCutoverDate } from '../ledger/openingBalance';
import { loadFormerRoleMoves } from '../ledger/partyRules';
import { loadRoleTrail, openingHolding, type RoleTrail } from '../ledger/roleAccountTrail';
import type { GuaranteeStatus } from '../projectGuaranteeList';
import { mappedAccount, type MappedAccount } from '../systemAccounts';
import { handMadeOnFormerAccounts, holdRemaps } from '../systemAccountRemap';
import { loadGuaranteeFacts, registerPerAccount, type GuaranteeFacts } from './guaranteeAsOf';
import { activeParty, dateOf, type CreateGuaranteeInput } from './guaranteePosting';

type Tx = Prisma.TransactionClient;

/** Error code: a guarantee paid on or after the cut-over date is a normal deposit with a journal. */
export const GUARANTEE_NOT_BEFORE_CUTOVER = 'GUARANTEE_NOT_BEFORE_CUTOVER';
/** Error code: no guarantee account holds this much beyond the registered guarantees. */
export const GUARANTEE_BALANCE_UNAVAILABLE = 'GUARANTEE_BALANCE_UNAVAILABLE';
/** Error code: another system account role uses the account whose balance would cover the guarantee. */
export const GUARANTEE_ACCOUNT_SHARED = 'GUARANTEE_ACCOUNT_SHARED';

/** What names an existing guarantee: no cash account, because nothing is posted. */
export type ExistingGuaranteeInput = Omit<CreateGuaranteeInput, 'accountId' | 'registerOnly'>;

/** The cut-over date; a guarantee paid from that day on is refused. */
async function cutoverAfter(tx: Tx, depositDay: Day): Promise<Day> {
  const { day: cutover } = await peekCutoverDate(tx);
  if (depositDay >= cutover) {
    throw new BusinessError(
      `Jaminan yang sudah ada di buku besar harus disetor sebelum tanggal saldo awal ${cutover}. Setoran mulai tanggal itu dicatat dengan akun kas/bank.`,
      GUARANTEE_NOT_BEFORE_CUTOVER,
    );
  }
  return cutover;
}

/** The first day the guarantee counts. */
async function openingDayOf(tx: Tx, cutover: Day): Promise<Day> {
  const cutoverYear = await fiscalYearOn(tx, startOfBusinessDay(cutover));
  return cutoverYear?.isClosed ? earliestOpenYearStart(tx, addDays(fiscalYearRange(cutoverYear).endDay, 1)) : cutover;
}

/** That day and its (open) fiscal year. */
async function openingYear(tx: Tx, cutover: Day): Promise<{ day: Day; fiscalYearId: string }> {
  const day = await openingDayOf(tx, cutover);
  // Nothing is posted, so the monthly lock does not apply; the year row stays locked against a close.
  const fiscalYear = await assertPeriodOpen(tx, { date: dateOf(day) }, 'uang jaminan', { ignoreLock: true });
  return { day, fiscalYearId: fiscalYear.id };
}

/** A balance beyond the registered guarantees. */
interface Unregistered {
  /** What can be a guarantee. */
  free: Decimal;
  /** The part of the balance left out of `free` because a person wrote it after the role left the account. */
  handMade: Decimal;
}

/**
 * What the ledger holds on each account beyond the registered guarantees, at the end of `asOf`, or over
 * the whole ledger without a day. A residue of a role move is not free either: the sweep takes it back.
 * Nor is what a person wrote on a former account after the role left it: a sweep leaves it there while
 * the register follows the sweep to the new account.
 */
async function unregisteredBalances(
  tx: Tx, accountIds: readonly string[], facts: readonly GuaranteeFacts[], trail: RoleTrail, asOf?: Day,
): Promise<(accountId: string) => Unregistered> {
  const ledger = asOf === undefined
    ? await accountMovements(tx, {}, { accountIds })
    : await accountBalancesAsOf(tx, asOf, { accountIds });
  const registered = registerPerAccount(facts, trail, asOf);
  const written = await handMadeOnFormerAccounts(tx, 'PROJECT_GUARANTEE', asOf);
  return (id) => {
    const row = ledger.get(id);
    const taken = registered.get(id);
    // Only an addition is left out: a correction that took money off the account did take it.
    const handMade = Decimal.max(written.get(id)?.toString() ?? 0, 0);
    const free = new Decimal(row?.debit.toString() ?? 0).minus(row?.credit.toString() ?? 0)
      .minus(taken?.register ?? 0).minus(taken?.residue ?? 0).minus(handMade);
    return { free, handMade };
  };
}

/** An account the opening balance may stand on. */
interface OpeningCandidate {
  account: MappedAccount;
  /** The account that balance is on now, after the later reclasses. */
  heldBy: MappedAccount;
  onOpening: Decimal;
  /** Unregistered both on the opening day and now. */
  available: Decimal;
  /** What a person wrote on the account after the role left it, dated on or before the opening day. */
  handMade: Decimal;
  /** Unregistered on the account itself, then and now, with that part. */
  withHandMade: Decimal;
}

interface CandidateOptions {
  /** Holds the account rows, so two registrations take turns. */
  lock: boolean;
  /** Registrations planned before this one, counted as if they were there. */
  pending?: readonly GuaranteeFacts[];
}

/**
 * The guarantee account and every account the role left, the current one first: a role can move without
 * its balance, and the opening balance may stand on the new account all along.
 */
async function openingCandidates(tx: Tx, openingDay: Day, { lock, pending = [] }: CandidateOptions): Promise<OpeningCandidate[]> {
  const mapped = await mappedAccount(tx, 'PROJECT_GUARANTEE');
  const former = (await loadFormerRoleMoves(tx)).filter((m) => m.role === 'PROJECT_GUARANTEE').map((m) => m.accountId);
  const trail = await loadRoleTrail(tx, 'PROJECT_GUARANTEE');
  const heldBy = new Map([mapped.id, ...former.reverse()].map((id) => [id, openingHolding(trail, { accountId: id, day: openingDay })]));
  const ids = [...new Set([...heldBy.keys(), ...heldBy.values()])];
  if (lock) await lockAccounts(tx, ids);

  const facts = [...await loadGuaranteeFacts(tx), ...pending];
  const onOpening = await unregisteredBalances(tx, ids, facts, trail, openingDay);
  const now = await unregisteredBalances(tx, ids, facts, trail);
  const accounts = await tx.account.findMany({ where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true } });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  return [...heldBy].flatMap(([id, heldById]) => {
    const account = byId.get(id);
    const held = byId.get(heldById);
    if (!account || !held) return [];
    const [then, today] = [onOpening(id), now(id)];
    return [{
      account, heldBy: held, onOpening: then.free, available: Decimal.min(then.free, now(heldById).free), handMade: then.handMade,
      withHandMade: Decimal.min(then.free.plus(then.handMade), today.free.plus(today.handMade)),
    }];
  });
}

interface SharedAccount {
  account: MappedAccount;
  role: SystemAccountRole;
}

/** The account of the candidate, then or now, that another role maps too: its balance also holds that role's amounts. */
async function sharedAccountOf(tx: Tx, c: OpeningCandidate): Promise<SharedAccount | null> {
  const row = await tx.systemAccountMapping.findFirst({
    where: { accountId: { in: [c.account.id, c.heldBy.id] }, role: { not: 'PROJECT_GUARANTEE' } },
    select: { role: true, accountId: true }, orderBy: { role: 'asc' },
  });
  return row && { account: row.accountId === c.account.id ? c.account : c.heldBy, role: row.role as SystemAccountRole };
}

/**
 * The guarantee account takes no journal from a person, so the money cannot be moved to it. With the role
 * back on the former account its whole balance is the role's again, and the next move takes it along.
 */
const handMadeBalanceError = ({ account, handMade }: OpeningCandidate, current: MappedAccount): BusinessError => new BusinessError(
  `Rp ${handMade.toFixed(2)} di akun ${account.accountNumber} ${account.name} dijurnal manual sesudah peran Uang Jaminan Proyek meninggalkan akun itu, jadi tidak ikut pindah saat akun bekas peran disapu. Petakan Uang Jaminan Proyek kembali ke ${account.accountNumber} ${account.name} di Pengaturan > Akun Sistem (saldo ikut dipindah), lalu daftarkan lagi. Sesudah itu peran boleh dipindah lagi ke ${current.accountNumber} ${current.name}.`,
  GUARANTEE_BALANCE_UNAVAILABLE,
);

/**
 * The account that held the guarantee at the end of the opening day: one account whose unregistered
 * balance covers the whole amount, then and now. Balances of several accounts are never added up, and
 * an account shared with another role is refused: its balance does not show whose money it is.
 */
async function openingAccount(tx: Tx, amount: Decimal, openingDay: Day, options: CandidateOptions): Promise<OpeningCandidate> {
  const candidates = await openingCandidates(tx, openingDay, options);
  let shared: SharedAccount | null = null;
  for (const c of candidates.filter((x) => x.available.gte(amount))) {
    const found = await sharedAccountOf(tx, c);
    if (found === null) return c;
    shared ??= found;
  }
  if (shared) {
    throw new BusinessError(
      `Akun ${shared.account.accountNumber} ${shared.account.name} juga dipakai peran ${SYSTEM_ACCOUNT_ROLES[shared.role].label}, jadi saldonya belum tentu uang jaminan. Petakan Uang Jaminan Proyek ke akun tersendiri dan pindahkan bagian jaminannya di saldo awal ke akun itu, lalu daftarkan lagi.`,
      GUARANTEE_ACCOUNT_SHARED,
    );
  }
  const written = candidates.find((c) => c.handMade.gt(0) && c.withHandMade.gte(amount));
  if (written) throw handMadeBalanceError(written, candidates[0].account);
  const best = candidates.reduce((top, c) => (
    c.available.gt(top.available) || (c.available.eq(top.available) && c.onOpening.gt(top.onOpening)) ? c : top));
  throw new BusinessError(
    `Saldo ${best.account.accountNumber} ${best.account.name} yang belum terdaftar sebagai jaminan Rp ${Decimal.max(best.available, 0).toFixed(2)} (per ${openingDay} dan sekarang), kurang dari Rp ${amount.toFixed(2)}. Betulkan saldo awal akun itu atau jumlah jaminannya.`,
    GUARANTEE_BALANCE_UNAVAILABLE,
  );
}

export interface CheckedGuarantee {
  party: { id: string; name: string };
  /** First day it counts in the register. */
  openingDay: Day;
  /** The account that held it at the end of that day, and the one its balance is on now. */
  account: MappedAccount;
  heldBy: MappedAccount;
  /** The guarantee as the register would read it, `pending` for the next check. */
  facts: GuaranteeFacts;
}

/**
 * What registerExistingGuaranteeInTx would store, or the refusal it would throw, read without a lock and
 * without a write, so it also runs in a READ ONLY transaction. `pending`: registrations planned before it.
 */
export async function checkExistingGuarantee(
  tx: Tx, input: ExistingGuaranteeInput, { pending, now = new Date() }: { pending?: readonly GuaranteeFacts[]; now?: Date } = {},
): Promise<CheckedGuarantee> {
  const party = await activeParty(tx, input.partyId);
  const openingDay = await openingDayOf(tx, await cutoverAfter(tx, input.date));
  if (!(await fiscalYearOn(tx, dateOf(openingDay)))) {
    throw new BusinessError(`Belum ada tahun buku untuk tanggal ${openingDay}. Buat tahun bukunya terlebih dahulu.`, FISCAL_YEAR_MISSING);
  }
  const amount = new Decimal(input.amount);
  const { account, heldBy } = await openingAccount(tx, amount, openingDay, { lock: false, pending });
  return {
    party: { id: party.id, name: party.name }, openingDay, account, heldBy,
    facts: {
      id: '', outFrom: input.date, isOpening: true, guaranteeAccountId: account.id, settlements: [],
      deposit: { day: openingDay, writtenAt: now, amount, isCancelled: false, cancelledAt: null },
    },
  };
}

/**
 * Registers a guarantee without a journal or a cash account. The caller owns the transaction and has
 * checked the journal.control right. `input.date` is the day the money really left, before the cut-over.
 */
export async function registerExistingGuaranteeInTx(
  tx: Tx, input: ExistingGuaranteeInput, userId: string, now: Date = new Date(),
) {
  await holdRemaps(tx);
  const party = await activeParty(tx, input.partyId);
  const cutover = await cutoverAfter(tx, input.date);
  const opening = await openingYear(tx, cutover);
  const date = dateOf(input.date);
  const guaranteeNumber = await generateDocumentNumber(tx, 'UJ', date, opening.fiscalYearId);
  const amount = new Decimal(input.amount);
  const { account } = await openingAccount(tx, amount, opening.day, { lock: true });
  const stored = await resolveCutoverDate(tx, userId);
  if (stored !== cutover) {
    throw new BusinessError(`Tanggal saldo awal berubah menjadi ${stored} saat saldo awal diproses. Ulangi penyimpanan.`, OPENING_DATE_MISMATCH);
  }

  return tx.projectGuarantee.create({
    data: {
      guaranteeNumber, date,
      partyId: party.id,
      guaranteeType: input.guaranteeType,
      projectName: input.projectName,
      referenceNo: input.referenceNo || null,
      amount: amount.toFixed(2),
      accountId: null,
      guaranteeAccountId: account.id,
      isOpening: true,
      openingAsOf: dateOf(opening.day),
      expectedReturnDate: input.expectedReturnDate ? dateOf(input.expectedReturnDate) : null,
      notes: input.notes || null,
      status: 'Disetor' satisfies GuaranteeStatus,
      fiscalYearId: opening.fiscalYearId,
      createdBy: userId,
      submittedAt: now,
    },
    include: { party: { select: { id: true, name: true } } },
  });
}
