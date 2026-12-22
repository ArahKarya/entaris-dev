// Registering a fixed asset together with the journal that carries its cost (E8-R4, PR-10.A4a), so the
// register and the asset account move by the same amount. Two sources so far (plan step 10 §2.4):
//   NEW_JOURNAL   posts DR asset / CR a cash, bank or non-control liability account, dated the
//                 acquisition day;
//   LINK_JOURNAL  posts nothing: an existing journal already debits the asset account, and the assets
//                 linked to it never claim more than that debit. Its day, from which the register counts
//                 the asset, is never after the first depreciation entry.
// Neither computes VAT: the cost is what the caller enters (owner decision #22).
// Lock order (§2.4): linked journal row, fiscal year, all numbers, all accounts.

import Decimal from 'decimal.js';
import type { FiscalYear, JournalSourceType, Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { businessDayOf } from '../../utils/businessDate';
import { reserveDocumentNumbers } from '../../utils/documentNumber';
import { assertPeriodOpen, PERIOD_CLOSED, type PeriodRef } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { assertPostableAccount, REGISTER_ACCOUNT_ROLES, TAX_ACCOUNT_ROLES, type PostableRule } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { postJournal } from '../ledger/postJournal';
import { ASSET_CANCELLED } from './assetJournalLink';
import type { AcquisitionSource } from './assetRegisterAsOf';
import { createFixedAssetInTx, type FixedAssetInput } from './fixedAssetCreate';
import { firstDepreciationPeriod } from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** The sources a registration may name; the others of ACQUISITION_SOURCES are not open to it. */
export const REGISTRATION_SOURCES = ['NEW_JOURNAL', 'LINK_JOURNAL'] as const satisfies readonly AcquisitionSource[];

/** Error code: the acquisition, or the linked journal, falls in a closed fiscal year. */
export const ACQUISITION_YEAR_CLOSED = 'ACQUISITION_YEAR_CLOSED';
export const ACQUISITION_JOURNAL_NOT_FOUND = 'ACQUISITION_JOURNAL_NOT_FOUND';
/** Error code: the journal is a draft, cancelled, or reversed by another journal. */
export const ACQUISITION_JOURNAL_INACTIVE = 'ACQUISITION_JOURNAL_INACTIVE';
/** Error code: a journal of this kind never carries a purchase a person recorded. */
export const ACQUISITION_JOURNAL_SOURCE = 'ACQUISITION_JOURNAL_SOURCE';
/** Error code: the journal also credits accumulated depreciation, so the asset is not newly bought. */
export const ACQUISITION_JOURNAL_HAS_ACCUMULATED = 'ACQUISITION_JOURNAL_HAS_ACCUMULATED';
/** Error code: the journal is dated after the asset's first depreciation entry. */
export const ACQUISITION_JOURNAL_TOO_LATE = 'ACQUISITION_JOURNAL_TOO_LATE';
/** Error code: the linked assets would cost more than the journal debits to their account. */
export const ACQUISITION_EXCEEDS_JOURNAL = 'ACQUISITION_EXCEEDS_JOURNAL';

// allowControl names the account's own role: postJournal reads one control map for all lines, and the
// register roles ACQUISITION_COUNTER_RULE restricts are in it.
const roleRule = (label: string, role: 'FIXED_ASSET' | 'ACCUM_DEPRECIATION' | 'DEPRECIATION_EXPENSE'): PostableRule => ({
  label,
  requireRoles: [role],
  allowControl: [role],
  alsoRestrict: TAX_ACCOUNT_ROLES,
});

/** The accounts of an asset, each mapped to its own role now (System Accounts), matched by account id. */
const ASSET_ACCOUNT_RULE = roleRule('Akun aset tetap', 'FIXED_ASSET');
const ACCUMULATED_ACCOUNT_RULE = roleRule('Akun akumulasi penyusutan', 'ACCUM_DEPRECIATION');
const EXPENSE_ACCOUNT_RULE = roleRule('Akun beban penyusutan', 'DEPRECIATION_EXPENSE');

/**
 * The counter account of an acquisition journal: an account mapped to CASH, or an active detail
 * liability account (a lease or a bank loan). Never a control account (owner decision #6: a payable
 * without its Invoice would differ from the subledger), a tax account or a register account. GET
 * /api/coa/flat?rule=asset_acquisition_counter lists the accounts it accepts.
 */
export const ACQUISITION_COUNTER_RULE: PostableRule = {
  label: 'Akun lawan perolehan aset',
  rootTypes: ['LIABILITY'],
  allowRoles: ['CASH'],
  allowControl: false,
  alsoRestrict: [...TAX_ACCOUNT_ROLES, ...REGISTER_ACCOUNT_ROLES],
  controlHint: 'Pilih akun Kas & Bank, atau akun hutang selain Hutang Usaha (misalnya hutang leasing atau bank).',
};

export type AcquisitionInput =
  | { source: 'NEW_JOURNAL'; counterAccountId: string }
  | { source: 'LINK_JOURNAL'; journalEntryId: string };

/** The acquisition a request asks for; 400 when the field its source needs is missing. */
export function acquisitionInputOf(body: {
  acquisitionSource: (typeof REGISTRATION_SOURCES)[number];
  counterAccountId?: string | null;
  acquisitionJournalEntryId?: string | null;
}): AcquisitionInput {
  if (body.acquisitionSource === 'NEW_JOURNAL') {
    if (!body.counterAccountId) throw new BusinessError('Akun lawan (kas, bank, atau hutang) wajib dipilih untuk jurnal perolehan.');
    return { source: 'NEW_JOURNAL', counterAccountId: body.counterAccountId };
  }
  if (!body.acquisitionJournalEntryId) throw new BusinessError('Jurnal perolehan yang ditautkan wajib dipilih.');
  return { source: 'LINK_JOURNAL', journalEntryId: body.acquisitionJournalEntryId };
}

export interface RegisterFixedAssetInput extends FixedAssetInput {
  /** Acquisition business day, `YYYY-MM-DD` (acquisitionDayOf); the schedule starts the month after. */
  acquisitionDay: string;
  acquisition: AcquisitionInput;
}

/**
 * Creates the asset, its depreciation schedule and, for NEW_JOURNAL, its acquisition journal, all in
 * the caller's transaction. `now` picks the month of the FA number and the journal's submittedAt.
 */
export async function registerFixedAssetInTx(
  tx: Tx,
  input: RegisterFixedAssetInput,
  actorId: string,
  { now = new Date() }: { now?: Date } = {},
): Promise<{ id: string; assetNumber: string; journalEntryId: string; scheduleEntries: number }> {
  const { acquisition, acquisitionDay } = input;
  const cost = new Decimal(input.acquisitionCost).toDecimalPlaces(2);
  const date = new Date(`${acquisitionDay}T00:00:00.000Z`);
  const isNew = acquisition.source === 'NEW_JOURNAL';
  const depreciates = new Decimal(input.salvageValue).toDecimalPlaces(2).lessThan(cost);

  const fiscalYear = isNew
    ? await assertPeriodOpen(tx, { date }, 'jurnal')
    : await claimLinkedJournal(tx, {
      journalEntryId: acquisition.journalEntryId, assetAccountId: input.assetAccountId, cost, date,
      firstEntryDay: depreciates ? `${firstDepreciationPeriod(acquisitionDay)}-01` : null,
    });

  const [[assetNumber], [entryNumber]] = await reserveDocumentNumbers(tx, [
    { prefix: 'FA', date: now, count: 1 },
    { prefix: 'JV', date, count: isNew ? 1 : 0 },
  ]);
  // Before the asset row: its foreign keys take a share lock on these accounts, and two registrations
  // holding one each would then wait for the other's posting.
  await lockAccounts(tx, [
    input.assetAccountId, input.depreciationAccountId, input.accumulatedDepAccountId, isNew ? acquisition.counterAccountId : null,
  ]);
  await assertPostableAccount(tx, input.assetAccountId, ASSET_ACCOUNT_RULE);
  await assertPostableAccount(tx, input.accumulatedDepAccountId, ACCUMULATED_ACCOUNT_RULE);
  await assertPostableAccount(tx, input.depreciationAccountId, EXPENSE_ACCOUNT_RULE);
  // Not left to postJournal: its lineRules replace the counter rule when the counter is the asset account.
  if (isNew) await assertPostableAccount(tx, acquisition.counterAccountId, ACQUISITION_COUNTER_RULE);

  const { id, scheduleEntries } = await createFixedAssetInTx(tx, input, {
    assetNumber,
    acquisitionDay,
    fiscalYearId: fiscalYear.id,
    createdBy: actorId,
    acquisition: { source: acquisition.source, journalEntryId: isNew ? null : acquisition.journalEntryId },
  });
  if (!isNew) return { id, assetNumber, journalEntryId: acquisition.journalEntryId, scheduleEntries };

  const narration = `Perolehan aset ${assetNumber}: ${input.name}`;
  const { journal } = await postJournal(tx, {
    date,
    narration,
    lines: [
      { accountId: input.assetAccountId, debit: cost, credit: 0, description: narration },
      { accountId: acquisition.counterAccountId, debit: 0, credit: cost, description: narration },
    ],
    sourceType: 'SYSTEM_DOC',
    sourceKey: sourceKeys.assetAcquisition(id),
    createdBy: actorId,
    entryNumber,
    accountRule: ACQUISITION_COUNTER_RULE,
    lineRules: new Map([[input.assetAccountId, ASSET_ACCOUNT_RULE]]),
    partyRule: 'off',
    expectFiscalYearId: fiscalYear.id,
    now,
  });
  await tx.fixedAsset.update({ where: { id }, data: { acquisitionJournalEntryId: journal.id } });
  return { id, assetNumber, journalEntryId: journal.id, scheduleEntries };
}

/** Journals a person records a purchase with; a payment request journal is SYSTEM_DOC and linked to its request. */
const LINKABLE_SOURCES: ReadonlySet<JournalSourceType> = new Set(['MANUAL', 'IMPORT', 'CASH_BOOK']);

interface LinkedJournalClaim {
  journalEntryId: string;
  assetAccountId: string;
  cost: Decimal;
  /** The acquisition day. */
  date: Date;
  /** Day of the asset's first depreciation entry, `YYYY-MM-DD`; null without a schedule. */
  firstEntryDay: string | null;
}

/**
 * Locks the journal, checks that it can carry `cost` more on the asset account next to the assets
 * already linked to it, and returns the fiscal year of the acquisition day. The lock makes two links to
 * one journal, and a link and a cancel (assertJournalNotLinkedToAsset), run one after the other.
 */
async function claimLinkedJournal(
  tx: Tx,
  { journalEntryId, assetAccountId, cost, date, firstEntryDay }: LinkedJournalClaim,
): Promise<FiscalYear> {
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ${journalEntryId} FOR UPDATE`;
  const journal = await tx.journalEntry.findUnique({
    where: { id: journalEntryId },
    select: {
      entryNumber: true, status: true, reversedById: true, sourceType: true, date: true, fiscalYearId: true,
      paymentRequest: { select: { id: true } },
      paymentRequestSettlement: { select: { id: true } },
      items: {
        where: { OR: [{ accountId: assetAccountId }, { account: { systemAccountMappings: { some: { role: 'ACCUM_DEPRECIATION' } } } }] },
        select: { accountId: true, debit: true, credit: true },
      },
    },
  });
  if (!journal) throw new BusinessError('Jurnal perolehan tidak ditemukan.', ACQUISITION_JOURNAL_NOT_FOUND);
  if (journal.status !== 'Submitted' || journal.reversedById) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} belum diposting, sudah dibatalkan, atau sudah dibalik, jadi tidak bisa menjadi jurnal perolehan aset.`,
      ACQUISITION_JOURNAL_INACTIVE,
    );
  }
  const linkable = journal.sourceType !== null && LINKABLE_SOURCES.has(journal.sourceType);
  if (!linkable && !journal.paymentRequest && !journal.paymentRequestSettlement) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} tidak bisa ditautkan ke aset. Pilih jurnal manual, impor jurnal, Buku Kas, atau Pengajuan Dana yang mencatat pembeliannya.`,
      ACQUISITION_JOURNAL_SOURCE,
    );
  }
  const accumulated = netDebit(journal.items.filter((i) => i.accountId !== assetAccountId)).negated();
  if (accumulated.greaterThan(0)) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} juga mengkredit akumulasi penyusutan sebesar Rp ${rupiah(accumulated)}, jadi asetnya sudah pernah disusutkan. Aset ini harus didaftarkan sebagai saldo awal aset, bukan dengan menautkan jurnal.`,
      ACQUISITION_JOURNAL_HAS_ACCUMULATED,
    );
  }
  // The register counts the asset from the journal's day; an earlier entry would be in the ledger only.
  const journalDay = businessDayOf(journal.date);
  if (firstEntryDay !== null && journalDay > firstEntryDay) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} bertanggal ${journalDay}, sesudah penyusutan pertama aset ini (${firstEntryDay}). Isi tanggal perolehan di bulan jurnal itu atau sesudahnya.`,
      ACQUISITION_JOURNAL_TOO_LATE,
    );
  }

  const linked = await tx.fixedAsset.aggregate({
    where: { acquisitionJournalEntryId: journalEntryId, assetAccountId, status: { not: ASSET_CANCELLED } },
    _sum: { acquisitionCost: true },
  });
  const debited = netDebit(journal.items.filter((i) => i.accountId === assetAccountId));
  const left = Decimal.max(debited.minus(linked._sum.acquisitionCost?.toString() ?? 0), 0);
  if (cost.greaterThan(left)) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} mendebit akun aset ini sebesar Rp ${rupiah(debited)} dan yang belum tertaut ke aset tinggal Rp ${rupiah(left)}, kurang dari harga perolehan Rp ${rupiah(cost)}.`,
      ACQUISITION_EXCEEDS_JOURNAL,
    );
  }

  await openYearOf(tx, { date: journal.date, fiscalYearId: journal.fiscalYearId });
  return openYearOf(tx, { date });
}

const netDebit = (items: ReadonlyArray<{ debit: Prisma.Decimal; credit: Prisma.Decimal }>): Decimal =>
  items.reduce((sum, i) => sum.plus(i.debit.toString()).minus(i.credit.toString()), new Decimal(0));

const rupiah = (amount: Decimal): string => amount.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 2 });

/**
 * The open fiscal year of a linked registration. The monthly lock does not apply, because linking posts
 * nothing. A closed year is refused for now: its months would leave depreciation that can never be
 * posted.
 */
async function openYearOf(tx: Tx, ref: PeriodRef): Promise<FiscalYear> {
  try {
    return await assertPeriodOpen(tx, ref, 'jurnal', { ignoreLock: true });
  } catch (error) {
    if (!(error instanceof BusinessError) || error.code !== PERIOD_CLOSED) throw error;
    throw new BusinessError(
      'Tanggal perolehan atau jurnalnya ada di tahun buku yang sudah ditutup, jadi aset ini belum bisa didaftarkan dengan menautkan jurnal.',
      ACQUISITION_YEAR_CLOSED,
    );
  }
}
