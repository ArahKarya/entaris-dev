// Registering a fixed asset together with the journal that carries its cost (E8-R4, PR-10.A4a), so the
// register and the asset account move by the same amount. The sources (plan step 10 §2.4):
//   NEW_JOURNAL   posts DR asset / CR a cash, bank or non-control liability account, dated the
//                 acquisition day. Refused when depreciation months lie before the cut-over date: that
//                 asset is an OPENING, or its purchase is linked;
//   LINK_JOURNAL  posts nothing: an existing journal already debits the asset account, and the assets
//                 linked to it never claim more than that debit, nor a balance an alreadyInGl opening
//                 took. Its day, from which the register counts the asset, is never after the first
//                 depreciation entry, or after its month for an asset depreciated from the purchase month
//                 (lastCostJournalDay). Months that can no longer be posted are decided at once
//                 (closedMonths);
//   LINK_PI       the same for a Purchase Invoice with a line on the asset account: the journal is the
//                 invoice's own, and its assets never cost more than the invoice booked there. See
//                 assetPurchaseInvoice.ts;
//   OPENING       owned before the cut-over date: DR asset / CR accumulated depreciation and opening
//                 equity on that date, or nothing when the ledger holds it already (alreadyInGl). See
//                 fixedAssetOpening.ts for both this and the closed months.
// NEW_JOURNAL also takes the price without PPN, the PPN and its treatment, and derives the cost from them
// (assetPurchaseVat.ts); the credited PPN is then a debit of its own. The others take the cost as entered.
// Lock order (§2.4): Purchase Invoice row, linked journal row, fiscal year, all numbers, all accounts, company settings.

import Decimal from 'decimal.js';
import type { FiscalYear, JournalSourceType, Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { businessDayOf } from '../../utils/businessDate';
import { reserveDocumentNumbers } from '../../utils/documentNumber';
import { assertPeriodOpen, businessDay, fiscalYearOn, PERIOD_CLOSED } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { assertPostableAccount, DOCUMENT_RULE, REGISTER_ACCOUNT_ROLES, TAX_ACCOUNT_ROLES, type PostableRule } from '../ledger/accountGuard';
import { sourceKeys } from '../ledger/journalSource';
import { postableMappedAccount } from '../ledger/systemRoleAccounts';
import { postJournal } from '../ledger/postJournal';
import { mappedAccount } from '../systemAccounts';
import { ASSET_CANCELLED } from './assetJournalLink';
import { claimPurchaseInvoice } from './assetPurchaseInvoice';
import { assetPurchaseVat, assetVatColumns, loadAssetVatSettings, type AssetPurchaseInput, type AssetPurchaseVat } from './assetPurchaseVat';
import type { AcquisitionSource } from './assetRegisterAsOf';
import {
  assetFigures, assetSchedule, createFixedAssetInTx, depreciationAccountsOf, loadDepreciationStart, type FixedAssetInput, type OpeningPosition,
} from './fixedAssetCreate';
import {
  assertClaimsInLedger, assertLinkedCostUnclaimed, assertNotInLedger, checkTogether, CLOSED_MONTHS_NOT_APPLICABLE, closedMonthsOf,
  newJournalTooEarlyError, openingOfClosedMonths, planArrears, resolveOpeningDay, rupiah, settleOpeningDay, undecidedMonthsError,
  type ArrearsMonth, type ClosedMonthsDecision, type LedgerClaim, type RowScope,
} from './fixedAssetOpening';
import { postDepreciationArrearsInTx } from './fixedAssetPosting';
import { depreciationOriginDay, lastCostJournalDay, type DepreciationStart, type MonthlyScheduleRow } from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** The sources a registration may name; the others of ACQUISITION_SOURCES are not open to it. */
export const REGISTRATION_SOURCES = ['NEW_JOURNAL', 'LINK_JOURNAL', 'LINK_PI', 'OPENING'] as const satisfies readonly AcquisitionSource[];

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

/** PPN Masukan, set by the server from its role; opened for its own line only. */
const INPUT_VAT_RULE: PostableRule = {
  label: 'Akun PPN Masukan',
  requireRoles: ['TAX_INPUT'],
  allowControl: ['TAX_INPUT'],
  alsoRestrict: [...TAX_ACCOUNT_ROLES, ...REGISTER_ACCOUNT_ROLES],
  controlHint: 'Perbaiki pemetaannya di Akun Sistem.',
};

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

/** What a linked acquisition says about the months that can no longer be posted. */
export interface ClosedMonthsInput {
  /** What happened to those months; needed when the schedule has some, refused when not. */
  closedMonths?: ClosedMonthsDecision;
  /** With IN_OPENING: what the ledger was charged, and the months left, when not as scheduled. */
  openingAccumulated?: number;
  remainingMonths?: number;
}

export type AcquisitionInput =
  | { source: 'NEW_JOURNAL'; counterAccountId: string }
  | ({ source: 'LINK_JOURNAL'; journalEntryId: string } & ClosedMonthsInput)
  | ({ source: 'LINK_PI'; purchaseInvoiceId: string } & ClosedMonthsInput)
  | {
    source: 'OPENING';
    /** Accumulated depreciation up to the day before the opening day. */
    openingAccumulated: number;
    /** Months left to depreciate from the opening day; needed while something is left to depreciate. */
    remainingMonths?: number;
    /** The ledger holds the cost and the accumulated depreciation already: post nothing. */
    alreadyInGl: boolean;
    /** Post the journal although the account holds an unregistered balance that large. */
    confirmNotInGl?: boolean;
  };

type LinkedAcquisition = Extract<AcquisitionInput, { source: 'LINK_JOURNAL' | 'LINK_PI' }>;

/** The acquisition fields of a request body. */
export interface AcquisitionRequest {
  acquisitionSource: (typeof REGISTRATION_SOURCES)[number];
  depreciationMethod?: FixedAssetInput['depreciationMethod'];
  counterAccountId?: string | null;
  acquisitionJournalEntryId?: string | null;
  acquisitionPurchaseInvoiceId?: string | null;
  closedMonths?: ClosedMonthsDecision | null;
  openingAccumulated?: number | null;
  remainingMonths?: number | null;
  alreadyInGl?: boolean;
  confirmNotInGl?: boolean;
}

/**
 * The acquisition a request asks for; 400 when a field its source needs is missing, or when it says
 * something about past depreciation that its source would drop.
 */
export function acquisitionInputOf(body: AcquisitionRequest): AcquisitionInput {
  const remainingMonths = body.remainingMonths ?? undefined;
  const givesPosition = typeof body.openingAccumulated === 'number' || remainingMonths !== undefined;
  const isLinked = body.acquisitionSource === 'LINK_JOURNAL' || body.acquisitionSource === 'LINK_PI';
  if ((body.closedMonths && !isLinked) || (givesPosition && body.acquisitionSource === 'NEW_JOURNAL')) {
    throw new BusinessError(
      'closedMonths hanya berlaku untuk LINK_JOURNAL dan LINK_PI; openingAccumulated dan remainingMonths hanya untuk OPENING, atau LINK_JOURNAL dan LINK_PI dengan closedMonths IN_OPENING.',
      CLOSED_MONTHS_NOT_APPLICABLE,
    );
  }
  const months: ClosedMonthsInput = {
    closedMonths: body.closedMonths ?? undefined, openingAccumulated: body.openingAccumulated ?? undefined, remainingMonths,
  };
  switch (body.acquisitionSource) {
    case 'NEW_JOURNAL':
      if (!body.counterAccountId) throw new BusinessError('Akun lawan (kas, bank, atau hutang) wajib dipilih untuk jurnal perolehan.');
      return { source: 'NEW_JOURNAL', counterAccountId: body.counterAccountId };
    case 'LINK_JOURNAL':
      if (!body.acquisitionJournalEntryId) throw new BusinessError('Jurnal perolehan yang ditautkan wajib dipilih.');
      return { source: 'LINK_JOURNAL', journalEntryId: body.acquisitionJournalEntryId, ...months };
    case 'LINK_PI':
      if (!body.acquisitionPurchaseInvoiceId) throw new BusinessError('Invoice pembelian yang mencatat aset ini wajib dipilih.');
      return { source: 'LINK_PI', purchaseInvoiceId: body.acquisitionPurchaseInvoiceId, ...months };
    case 'OPENING': {
      // Never assumed to be 0: the gain or loss of a later disposal would be wrong by all of it.
      const openingAccumulated = body.openingAccumulated ?? (body.depreciationMethod === 'none' ? 0 : null);
      if (openingAccumulated === null) {
        throw new BusinessError('Akumulasi penyusutan awal wajib diisi untuk saldo awal aset (0 bila belum pernah disusutkan).');
      }
      return {
        source: 'OPENING', openingAccumulated, remainingMonths,
        alreadyInGl: body.alreadyInGl ?? false, confirmNotInGl: body.confirmNotInGl,
      };
    }
  }
}

/** With `purchasePrice` the acquisition cost is derived, and `acquisitionCost` of the request is not used. */
export interface RegisterFixedAssetInput extends FixedAssetInput, AssetPurchaseInput {
  /** Acquisition business day, `YYYY-MM-DD` (acquisitionDayOf); it decides the first month (depreciationStartOf). */
  acquisitionDay: string;
  acquisition: AcquisitionInput;
}

/** The journal a registration posts: DR the asset account at cost and `inputVat`, CR `credits`. */
interface AcquisitionJournal {
  date: Date;
  title: string;
  credits: Array<{ accountId: string; amount: Decimal }>;
  /** The credited PPN of the purchase. */
  inputVat?: { accountId: string; amount: Decimal };
  sourceType: JournalSourceType;
  /** Rule of the credit accounts, except the accumulated depreciation account. */
  creditRule: PostableRule;
}

/** What a source decided before any number or account is locked. */
interface RegistrationPlan {
  /** Rule of the first depreciated month, stored on the asset. */
  start: DepreciationStart;
  /** fixed_assets.fiscal_year_id. */
  fiscalYear: FiscalYear;
  /** null = nothing is posted. */
  journal: AcquisitionJournal | null;
  linkedJournalId?: string;
  purchaseInvoiceId?: string;
  opening?: OpeningPosition;
  /** Closed months to catch up; retainedEarningsId is set when one of them is debited to it. */
  arrears?: { months: ArrearsMonth[]; retainedEarningsId: string | null };
  /** Opening day the company's cut-over date must still give once the accounts are locked. */
  openingDay?: string;
  /** What the ledger must hold already, checked once the accounts are locked. */
  claims?: LedgerClaim[];
  /** Day of the linked journal, whose debit no alreadyInGl asset may have taken. */
  linkedJournalDay?: string;
  /** The ledger must not hold the cost yet. */
  refuseDuplicate?: boolean;
  /** The split PPN of the purchase, stored on the asset. */
  purchase?: AssetPurchaseVat;
}

const dateOf = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const money = (amount: number): Decimal => new Decimal(amount).toDecimalPlaces(2);

/** What a source decides itself; planRegistration adds the rest. */
type SourcePlan = Omit<RegistrationPlan, 'start'>;

/**
 * The months of `schedule` that can no longer be posted (closedMonthsOf), each on the day it would be
 * journalled for an asset the register counts from `recognisedOn`.
 */
function closedMonths(tx: Tx, schedule: readonly MonthlyScheduleRow[], recognisedOn: string, start: DepreciationStart): Promise<MonthlyScheduleRow[]> {
  return closedMonthsOf(tx, schedule.map((row) => ({
    ...row, periodDate: dateOf(depreciationOriginDay(businessDay(row.periodDate), recognisedOn, start)),
  })));
}

async function planNewJournal(
  tx: Tx, input: RegisterFixedAssetInput, acquisition: Extract<AcquisitionInput, { source: 'NEW_JOURNAL' }>,
  { start, purchase }: { start: DepreciationStart; purchase: AssetPurchaseVat | null },
): Promise<SourcePlan> {
  const date = dateOf(input.acquisitionDay);
  const fiscalYear = await assertPeriodOpen(tx, { date }, 'jurnal');
  const closed = await closedMonths(tx, assetSchedule(input, { acquisitionDay: input.acquisitionDay, start }), input.acquisitionDay, start);
  if (closed.length > 0) throw newJournalTooEarlyError(closed);
  const credited = purchase?.credited ?? new Decimal(0);
  return {
    fiscalYear,
    ...(purchase ? { purchase } : {}),
    journal: {
      date,
      title: 'Perolehan aset',
      credits: [{ accountId: acquisition.counterAccountId, amount: assetFigures(input).cost.plus(credited) }],
      ...(credited.isZero() ? {} : { inputVat: { accountId: (await postableMappedAccount(tx, 'TAX_INPUT')).id, amount: credited } }),
      sourceType: 'SYSTEM_DOC',
      creditRule: ACQUISITION_COUNTER_RULE,
    },
  };
}

/** Claims `input`'s cost on the journal, or on the Purchase Invoice, it is linked to. */
async function claimLink(
  tx: Tx, input: RegisterFixedAssetInput, acquisition: LinkedAcquisition,
  { firstEntryDay, start, earlier }: { firstEntryDay: string | null; start: DepreciationStart; earlier: readonly RegisterFixedAssetInput[] },
): Promise<Pick<RegistrationPlan, 'fiscalYear' | 'linkedJournalId' | 'purchaseInvoiceId'> & { linkedJournalDay: string }> {
  const date = dateOf(input.acquisitionDay);
  const claim = {
    assetAccountId: input.assetAccountId, cost: assetFigures(input).cost, firstEntryDay, start,
    alsoClaimed: linkedCostOf(earlier.filter((i) => sharesLink(i, input))),
  };
  if (acquisition.source === 'LINK_JOURNAL') {
    const { fiscalYear, journalDay } = await claimLinkedJournal(tx, { ...claim, journalEntryId: acquisition.journalEntryId, date });
    return { fiscalYear, linkedJournalId: acquisition.journalEntryId, linkedJournalDay: journalDay };
  }
  const { purchaseInvoiceId } = acquisition;
  const { journalEntryId, journalDay } = await claimPurchaseInvoice(tx, { ...claim, purchaseInvoiceId });
  return { fiscalYear: await registrationYear(tx, date), linkedJournalId: journalEntryId, purchaseInvoiceId, linkedJournalDay: journalDay };
}

async function planLinked(
  tx: Tx, input: RegisterFixedAssetInput, acquisition: LinkedAcquisition,
  { now, start, earlier }: { now: Date; start: DepreciationStart; earlier: readonly RegisterFixedAssetInput[] },
): Promise<SourcePlan> {
  const schedule = assetSchedule(input, { acquisitionDay: input.acquisitionDay, start });
  const firstEntryDay = schedule.length > 0 ? businessDayOf(schedule[0].periodDate) : null;
  const link = await claimLink(tx, input, acquisition, { firstEntryDay, start, earlier });
  const plan: SourcePlan = { ...link, journal: null };
  const closed = await closedMonths(tx, schedule, link.linkedJournalDay, start);
  assertClosedMonthsInput(acquisition, closed.length > 0);
  if (closed.length === 0) return plan;
  if (!acquisition.closedMonths) throw undecidedMonthsError(closed);

  if (acquisition.closedMonths === 'ARREARS') {
    const months = await planArrears(tx, closed, now);
    const usesRetained = months.some((m) => m.counter === 'RETAINED_EARNINGS');
    return { ...plan, arrears: { months, retainedEarningsId: usesRetained ? (await mappedAccount(tx, 'RETAINED_EARNINGS')).id : null } };
  }
  // From the rows of the schedule: the opening starts the month after the 1st of the last one.
  const opening = openingOfClosedMonths(schedule.slice(0, closed.length), input.usefulLifeMonths ?? 0, {
    accumulated: acquisition.openingAccumulated === undefined ? undefined : money(acquisition.openingAccumulated),
    months: acquisition.remainingMonths,
  });
  const accumulatedId = depreciationAccountsOf(input)?.accumulatedId;
  return {
    ...plan,
    opening,
    claims: accumulatedId ? [{ accountId: accumulatedId, kind: 'ACCUM', amount: opening.accumulated, asOf: opening.asOf }] : [],
  };
}

const linkOf = ({ acquisition: a }: RegisterFixedAssetInput): string | null => {
  if (a.source === 'LINK_JOURNAL') return a.journalEntryId;
  return a.source === 'LINK_PI' ? a.purchaseInvoiceId : null;
};

/** Both take their cost from the same journal or Purchase Invoice, on the same asset account. */
const sharesLink = (a: RegisterFixedAssetInput, b: RegisterFixedAssetInput): boolean =>
  linkOf(a) !== null && linkOf(a) === linkOf(b) && a.assetAccountId === b.assetAccountId;

const linkedCostOf = (inputs: readonly RegisterFixedAssetInput[]): Decimal =>
  inputs.reduce((sum, i) => sum.plus(assetFigures(i).cost), new Decimal(0));

/**
 * Refuses what a linked registration would otherwise drop: a caller who says the ledger was charged for
 * some months, while the schedule charges every one of them again.
 */
export function assertClosedMonthsInput(acquisition: ClosedMonthsInput, hasClosedMonths: boolean): void {
  const givesPosition = acquisition.openingAccumulated !== undefined || acquisition.remainingMonths !== undefined;
  if (!hasClosedMonths && (acquisition.closedMonths || givesPosition)) {
    throw new BusinessError(
      'Aset ini tidak punya bulan penyusutan di tahun buku tertutup atau sebelum tanggal saldo awal, jadi closedMonths, openingAccumulated, dan remainingMonths tidak berlaku. Semua bulannya masih bisa diposting dari jadwal aset; bila sebagian sudah dijurnal manual, batalkan jurnal itu dulu.',
      CLOSED_MONTHS_NOT_APPLICABLE,
    );
  }
  if (acquisition.closedMonths === 'ARREARS' && givesPosition) {
    throw new BusinessError(
      'openingAccumulated dan remainingMonths hanya berlaku untuk closedMonths IN_OPENING. ARREARS menyusulkan semua bulan tertutup sebesar jadwalnya.',
      CLOSED_MONTHS_NOT_APPLICABLE,
    );
  }
}

async function planOpening(
  tx: Tx, input: RegisterFixedAssetInput, acquisition: Extract<AcquisitionInput, { source: 'OPENING' }>, start: DepreciationStart,
): Promise<SourcePlan> {
  const { day, fiscalYear } = await resolveOpeningDay(tx, input.acquisitionDay, acquisition.alreadyInGl);
  const accumulated = money(acquisition.openingAccumulated);
  const { cost } = assetFigures(input);
  const accumulatedId = depreciationAccountsOf(input)?.accumulatedId;
  const opening: OpeningPosition = { accumulated, asOf: day, months: acquisition.remainingMonths ?? 0 };
  // Refuses bad figures before they become journal lines; createFixedAssetInTx builds the same rows again.
  assetSchedule(input, { acquisitionDay: input.acquisitionDay, start, opening });

  if (acquisition.alreadyInGl) {
    return {
      fiscalYear, journal: null, opening, openingDay: day,
      claims: [
        { accountId: input.assetAccountId, kind: 'COST', amount: cost, asOf: day },
        ...(accumulatedId ? [{ accountId: accumulatedId, kind: 'ACCUM' as const, amount: accumulated, asOf: day }] : []),
      ],
    };
  }
  const equity = await mappedAccount(tx, 'OPENING_EQUITY');
  return {
    fiscalYear,
    opening,
    journal: {
      date: dateOf(day),
      title: 'Saldo awal aset',
      credits: [
        ...(accumulatedId ? [{ accountId: accumulatedId, amount: accumulated }] : []),
        { accountId: equity.id, amount: cost.minus(accumulated) },
      ].filter((c) => !c.amount.isZero()),
      sourceType: 'OPENING',
      creditRule: DOCUMENT_RULE,
    },
    openingDay: day,
    refuseDuplicate: !acquisition.confirmNotInGl,
  };
}

/** `earlier` = the inputs registered before this one in the same call: what they link to a journal is taken. */
async function planRegistration(
  tx: Tx, input: RegisterFixedAssetInput,
  ctx: { now: Date; start: DepreciationStart; purchase: AssetPurchaseVat | null; earlier: readonly RegisterFixedAssetInput[] },
): Promise<RegistrationPlan> {
  return { start: ctx.start, ...(await planSource(tx, input, ctx)) };
}

function planSource(tx: Tx, input: RegisterFixedAssetInput, ctx: Parameters<typeof planRegistration>[2]): Promise<SourcePlan> {
  const { acquisition } = input;
  switch (acquisition.source) {
    case 'NEW_JOURNAL': return planNewJournal(tx, input, acquisition, ctx);
    case 'LINK_JOURNAL':
    case 'LINK_PI': return planLinked(tx, input, acquisition, ctx);
    case 'OPENING': return planOpening(tx, input, acquisition, ctx.start);
  }
}

export interface RegisteredAsset {
  id: string;
  assetNumber: string;
  /** The journal that carries the cost; null for an opening the ledger held already. */
  journalEntryId: string | null;
  scheduleEntries: number;
}

const plainScope: RowScope = (_index, run) => run();

/**
 * Creates the asset, its depreciation schedule and the journals its source asks for (acquisition, opening
 * balance, arrears of closed months), all in the caller's transaction. `now` picks the month of the FA
 * number, the journals' submittedAt and the day arrears are posted on. The caller checks the right
 * ARREARS needs (journal.control).
 */
export async function registerFixedAssetInTx(
  tx: Tx,
  input: RegisterFixedAssetInput,
  actorId: string,
  { now }: { now?: Date } = {},
): Promise<RegisteredAsset> {
  const [asset] = await registerFixedAssetsInTx(tx, [input], actorId, { now });
  return asset;
}

/** What a caller with several assets adds; `beforeClaims` is for the totals of a file. */
export interface RegisterOptions {
  now?: Date;
  inRow?: RowScope;
  /** Runs once the accounts are locked and checked, before what the inputs claim is compared with the ledger. */
  beforeClaims?: (ctx: RegistrationTotals) => Promise<void>;
}

export interface RegistrationTotals {
  /** The inputs with their derived cost. */
  inputs: readonly RegisterFixedAssetInput[];
  /** The one opening day of the OPENING inputs; null without any. */
  openingDay: string | null;
}

interface Registrations {
  inputs: readonly RegisterFixedAssetInput[];
  plans: readonly RegistrationPlan[];
}

const totalsOf = ({ inputs, plans }: Registrations): RegistrationTotals => ({ inputs, openingDay: plans.find((p) => p.openingDay)?.openingDay ?? null });

/** Decides every input before a number or an account is locked. */
async function planRegistrations(tx: Tx, requested: readonly RegisterFixedAssetInput[], { now, inRow }: { now: Date; inRow: RowScope }): Promise<Registrations> {
  const { inputs, purchases } = await resolvePurchases(tx, requested, inRow);
  const startOf = await loadDepreciationStart(tx);
  const plans: RegistrationPlan[] = [];
  for (const [index, input] of inputs.entries()) {
    plans.push(await inRow(index, () => planRegistration(tx, input, {
      now, start: startOf(input.acquisitionDay), purchase: purchases[index], earlier: inputs.slice(0, index),
    })));
  }
  return { inputs, plans };
}

/** What the inputs say about the ledger, as one sum per account. */
async function assertLedgerClaims(tx: Tx, { inputs, plans }: Registrations, inRow: RowScope): Promise<void> {
  await assertClaimsInLedger(tx, plans.flatMap((p, row) => (p.claims ?? []).map((c) => ({ ...c, row }))), inRow);
  await assertNotInLedger(tx, inputs.flatMap((input, row) => (plans[row].refuseDuplicate
    ? [{ row, name: input.name, accountId: input.assetAccountId, cost: assetFigures(input).cost }]
    : [])), inRow);
}

/**
 * Every refusal registerFixedAssetsInTx would give, without storing anything: no number is reserved and no
 * cut-over date is kept. `compareTotals` answers whether the totals agree; when not, the claims are not
 * checked, because they would only repeat the difference.
 */
export async function previewFixedAssetsInTx(
  tx: Tx,
  requested: readonly RegisterFixedAssetInput[],
  { now = new Date(), inRow = plainScope, compareTotals }: { now?: Date; inRow?: RowScope; compareTotals: (ctx: RegistrationTotals) => Promise<boolean> },
): Promise<RegisterFixedAssetInput[]> {
  const planned = await planRegistrations(tx, requested, { now, inRow });
  await assertRegistrationAccounts(tx, planned.inputs, inRow);
  if (await compareTotals(totalsOf(planned))) {
    await assertLedgerClaims(tx, planned, inRow);
    for (const index of planned.inputs.keys()) await assertLinkedSum(tx, planned.inputs, planned.plans, index, inRow);
  }
  return [...planned.inputs];
}

/**
 * registerFixedAssetInTx for several assets, in order. Every input is planned before a number or an account
 * is locked, so the lock order above holds for all of them together, and what they claim to be in the
 * ledger already is checked as one sum per account.
 */
export async function registerFixedAssetsInTx(
  tx: Tx,
  requested: readonly RegisterFixedAssetInput[],
  actorId: string,
  { now = new Date(), inRow = plainScope, beforeClaims }: RegisterOptions = {},
): Promise<RegisteredAsset[]> {
  const planned = await planRegistrations(tx, requested, { now, inRow });
  const { inputs, plans } = planned;

  // The arrears take their DEP numbers again when they post; asking here takes those series before the accounts.
  const [assetNumbers, ...entryNumbers] = await reserveDocumentNumbers(tx, [
    { prefix: 'FA', date: now, count: inputs.length },
    ...plans.map(({ journal }) => ({ prefix: 'JV' as const, date: journal?.date ?? now, count: journal ? 1 : 0 })),
    ...plans.flatMap(({ arrears }) => (arrears?.months ?? []).map(({ day }) => ({ prefix: 'DEP' as const, date: day, count: 1 }))),
  ]);
  // Before the asset rows: their foreign keys take a share lock on these accounts, and two registrations
  // holding one each would then wait for the other's posting.
  await lockAccounts(tx, inputs.flatMap((input, index) => [
    input.assetAccountId, input.depreciationAccountId, input.accumulatedDepAccountId, plans[index].arrears?.retainedEarningsId,
    ...(plans[index].journal?.credits ?? []).map((c) => c.accountId), plans[index].journal?.inputVat?.accountId,
  ]));
  await assertRegistrationAccounts(tx, inputs, inRow);
  for (const day of new Set(plans.flatMap((p) => p.openingDay ?? []))) await settleOpeningDay(tx, day, actorId);
  await beforeClaims?.(totalsOf(planned));
  await assertLedgerClaims(tx, planned, inRow);

  const registered: RegisteredAsset[] = [];
  for (const [index, input] of inputs.entries()) {
    await assertLinkedSum(tx, inputs, plans, index, inRow);
    registered.push(await inRow(index, () => createRegistration(tx, input, plans[index], {
      assetNumber: assetNumbers[index], entryNumber: entryNumbers[index][0], actorId, now,
    })));
  }
  return registered;
}

/** The inputs with the cost their purchase price and PPN give, and that split per input. */
async function resolvePurchases(
  tx: Tx, requested: readonly RegisterFixedAssetInput[], inRow: RowScope,
): Promise<{ inputs: RegisterFixedAssetInput[]; purchases: Array<AssetPurchaseVat | null> }> {
  const settings = await loadAssetVatSettings(tx, requested);
  const purchases: Array<AssetPurchaseVat | null> = [];
  for (const [index, input] of requested.entries()) {
    purchases.push(await inRow(index, async () => assetPurchaseVat(input, { source: input.acquisition.source, day: input.acquisitionDay, settings })));
  }
  return {
    purchases,
    inputs: requested.map((input, index) => ({ ...input, acquisitionCost: purchases[index]?.cost.toNumber() ?? input.acquisitionCost })),
  };
}

/** Each account of `inputs` under the rule of its use, checked once however many assets share it. */
async function assertRegistrationAccounts(tx: Tx, inputs: readonly RegisterFixedAssetInput[], inRow: RowScope): Promise<void> {
  const checked = new Set<string>();
  const check = async (accountId: string, rule: PostableRule): Promise<void> => {
    const key = `${rule.label}:${accountId}`;
    if (checked.has(key)) return;
    await assertPostableAccount(tx, accountId, rule);
    checked.add(key);
  };
  for (const [index, input] of inputs.entries()) {
    await inRow(index, async () => {
      const accounts = depreciationAccountsOf(input);
      await check(input.assetAccountId, ASSET_ACCOUNT_RULE);
      if (accounts) {
        await check(accounts.accumulatedId, ACCUMULATED_ACCOUNT_RULE);
        await check(accounts.expenseId, EXPENSE_ACCOUNT_RULE);
      }
      // Not left to postJournal: its lineRules replace the counter rule when the counter is the asset account.
      if (input.acquisition.source === 'NEW_JOURNAL') await check(input.acquisition.counterAccountId, ACQUISITION_COUNTER_RULE);
    });
  }
}

/**
 * assertLinkedCostUnclaimed for every input that shares the link of `index`, as one sum, before the first of them is stored; nothing for the rest.
 */
async function assertLinkedSum(
  tx: Tx, inputs: readonly RegisterFixedAssetInput[], plans: readonly RegistrationPlan[], index: number, inRow: RowScope,
): Promise<void> {
  const { linkedJournalDay } = plans[index];
  if (!linkedJournalDay) return;
  const { assetAccountId } = inputs[index];
  const rows = [...inputs.keys()].filter((i) => sharesLink(inputs[i], inputs[index]));
  if (rows[0] !== index) return;
  const cost = linkedCostOf(rows.map((i) => inputs[i]));
  await checkTogether(tx, assetAccountId, rows, inRow, () => assertLinkedCostUnclaimed(tx, assetAccountId, cost, linkedJournalDay));
}

/** Writes one planned registration; numbers reserved and accounts locked and checked by the caller. */
async function createRegistration(
  tx: Tx,
  input: RegisterFixedAssetInput,
  plan: RegistrationPlan,
  { assetNumber, entryNumber, actorId, now }: { assetNumber: string; entryNumber: string | undefined; actorId: string; now: Date },
): Promise<RegisteredAsset> {
  const { cost } = assetFigures(input);
  const { journal, arrears } = plan;

  const { id, scheduleEntries } = await createFixedAssetInTx(tx, input, {
    assetNumber,
    acquisitionDay: input.acquisitionDay,
    start: plan.start,
    fiscalYearId: plan.fiscalYear.id,
    createdBy: actorId,
    acquisition: { source: input.acquisition.source, journalEntryId: plan.linkedJournalId ?? null, purchaseInvoiceId: plan.purchaseInvoiceId ?? null },
    opening: plan.opening,
  });
  if (arrears) await postLateMonths(tx, id, arrears.months, actorId, now);
  if (!journal) return { id, assetNumber, journalEntryId: plan.linkedJournalId ?? null, scheduleEntries };

  const accounts = depreciationAccountsOf(input);
  const narration = `${journal.title} ${assetNumber}: ${input.name}`;
  const { journal: posted } = await postJournal(tx, {
    date: journal.date,
    narration,
    lines: [
      { accountId: input.assetAccountId, debit: cost, credit: 0, description: narration },
      ...(journal.inputVat ? [{ accountId: journal.inputVat.accountId, debit: journal.inputVat.amount, credit: 0, description: `PPN Masukan ${narration}` }] : []),
      ...journal.credits.map((c) => ({ accountId: c.accountId, debit: 0, credit: c.amount, description: narration })),
    ],
    sourceType: journal.sourceType,
    sourceKey: sourceKeys.assetAcquisition(id),
    createdBy: actorId,
    entryNumber,
    accountRule: journal.creditRule,
    lineRules: new Map([
      ...(accounts ? [[accounts.accumulatedId, ACCUMULATED_ACCOUNT_RULE] as const] : []),
      [input.assetAccountId, ASSET_ACCOUNT_RULE] as const,
      ...(journal.inputVat ? [[journal.inputVat.accountId, INPUT_VAT_RULE] as const] : []),
    ]),
    partyRule: 'off',
    expectFiscalYearId: plan.fiscalYear.id,
    now,
  });
  await tx.fixedAsset.update({ where: { id }, data: { acquisitionJournalEntryId: posted.id, ...(plan.purchase ? assetVatColumns(plan.purchase) : {}) } });
  return { id, assetNumber, journalEntryId: posted.id, scheduleEntries };
}

/** Each account of an asset is mapped to its own role now; `accounts` is null for an asset without depreciation. */
export async function assertAssetAccounts(
  tx: Tx, assetAccountId: string, accounts: { expenseId: string; accumulatedId: string } | null,
): Promise<void> {
  await assertPostableAccount(tx, assetAccountId, ASSET_ACCOUNT_RULE);
  if (!accounts) return;
  await assertPostableAccount(tx, accounts.accumulatedId, ACCUMULATED_ACCOUNT_RULE);
  await assertPostableAccount(tx, accounts.expenseId, EXPENSE_ACCOUNT_RULE);
}

/** Catches up the closed months of an asset registered or confirmed late, each against the counter planArrears chose. */
export async function postLateMonths(
  tx: Tx, assetId: string, months: readonly ArrearsMonth[], actorId: string, now: Date, { allowDisposed }: { allowDisposed?: boolean } = {},
): Promise<void> {
  for (const counter of ['EXPENSE', 'RETAINED_EARNINGS'] as const) {
    const seqs = months.filter((m) => m.counter === counter).map((m) => m.seq);
    if (seqs.length === 0) continue;
    const entries = await tx.depreciationEntry.findMany({ where: { fixedAssetId: assetId, seq: { in: seqs } }, select: { id: true } });
    await postDepreciationArrearsInTx(tx, {
      assetId,
      entryIds: entries.map((e) => e.id),
      counter,
      actorId,
      now,
      allowDisposed,
      // The caller chose ARREARS over IN_OPENING: these months were never charged.
      confirmNotInOpening: true,
      reason: 'aset didaftarkan terlambat',
    });
  }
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
  /** The asset's rule; left out = NEXT_MONTH, the rule of every asset confirmed or repaired later. */
  start?: DepreciationStart;
  /** Cost that assets handled in the same transaction, but not stored yet, take from this journal and account. */
  alsoClaimed?: Decimal;
}

/**
 * Locks the journal, checks it (assertLinkableJournal), and returns its number and day with the fiscal year of
 * the acquisition day. The lock makes two links to one journal, and a link and a cancel
 * (assertJournalNotLinkedToAsset), run one after the other.
 */
export async function claimLinkedJournal(tx: Tx, claim: LinkedJournalClaim): Promise<{ fiscalYear: FiscalYear; entryNumber: string; journalDay: string }> {
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ${claim.journalEntryId} FOR UPDATE`;
  const journal = await assertLinkableJournal(tx, claim);
  return { fiscalYear: await registrationYear(tx, claim.date), ...journal };
}

/**
 * Refuses a journal that cannot carry `cost` more on the asset account next to the assets already linked to
 * it. Takes no lock, so the dry run of a repair (services/repair/fixedAssetCatchUp.ts) refuses the same journals.
 */
export async function assertLinkableJournal(
  tx: Tx,
  { journalEntryId, assetAccountId, cost, firstEntryDay, start = 'NEXT_MONTH', alsoClaimed }: Omit<LinkedJournalClaim, 'date'>,
): Promise<{ entryNumber: string; journalDay: string }> {
  const journal = await tx.journalEntry.findUnique({
    where: { id: journalEntryId },
    select: {
      entryNumber: true, status: true, reversedById: true, sourceType: true, date: true,
      paymentRequest: { select: { id: true } },
      paymentRequestSettlement: { select: { id: true } },
      // Every month of a settlement and every accrual; the direct link above names the last settlement journal only.
      paymentRequestJournal: { select: { id: true } },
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
  if (!linkable && !journal.paymentRequest && !journal.paymentRequestSettlement && !journal.paymentRequestJournal) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} tidak bisa ditautkan ke aset. Pilih jurnal manual, impor jurnal, Buku Kas, atau Pengajuan Pembayaran yang mencatat pembeliannya.`,
      ACQUISITION_JOURNAL_SOURCE,
    );
  }
  const accumulated = netDebit(journal.items.filter((i) => i.accountId !== assetAccountId)).negated();
  if (accumulated.greaterThan(0)) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} juga mengkredit akumulasi penyusutan sebesar Rp ${rupiah(accumulated)}, jadi asetnya sudah pernah disusutkan. Daftarkan aset ini sebagai saldo awal yang sudah ada di buku besar, bukan dengan menautkan jurnal.`,
      ACQUISITION_JOURNAL_HAS_ACCUMULATED,
    );
  }
  // The register counts the asset from the journal's day; an earlier entry would be in the ledger only.
  const journalDay = businessDayOf(journal.date);
  if (firstEntryDay !== null && journalDay > lastCostJournalDay(firstEntryDay, start)) {
    throw new BusinessError(
      start === 'PURCHASE_MONTH'
        ? `Jurnal ${journal.entryNumber} bertanggal ${journalDay}, sesudah bulan pertama penyusutan aset ini (${firstEntryDay.slice(0, 7)}). Isi tanggal perolehan di bulan jurnal itu atau sesudahnya.`
        : `Jurnal ${journal.entryNumber} bertanggal ${journalDay}, sesudah penyusutan pertama aset ini (${firstEntryDay}). Isi tanggal perolehan di bulan jurnal itu atau sesudahnya.`,
      ACQUISITION_JOURNAL_TOO_LATE,
    );
  }

  const linked = await tx.fixedAsset.aggregate({
    where: { acquisitionJournalEntryId: journalEntryId, assetAccountId, status: { not: ASSET_CANCELLED } },
    _sum: { acquisitionCost: true },
  });
  const debited = netDebit(journal.items.filter((i) => i.accountId === assetAccountId));
  const left = Decimal.max(debited.minus(linked._sum.acquisitionCost?.toString() ?? 0).minus(alsoClaimed ?? 0), 0);
  if (cost.greaterThan(left)) {
    throw new BusinessError(
      `Jurnal ${journal.entryNumber} mendebit akun aset ini sebesar Rp ${rupiah(debited)} dan yang belum tertaut ke aset tinggal Rp ${rupiah(left)}, kurang dari harga perolehan Rp ${rupiah(cost)}.`,
      ACQUISITION_EXCEEDS_JOURNAL,
    );
  }

  return { entryNumber: journal.entryNumber, journalDay };
}

const netDebit = (items: ReadonlyArray<{ debit: Prisma.Decimal; credit: Prisma.Decimal }>): Decimal =>
  items.reduce((sum, i) => sum.plus(i.debit.toString()).minus(i.credit.toString()), new Decimal(0));

/**
 * The fiscal year of a linked registration, share-locked, open or closed: linking posts nothing, so
 * neither the monthly lock nor a closed year refuses it (closedMonthsOf looks at the schedule).
 */
async function registrationYear(tx: Tx, date: Date): Promise<FiscalYear> {
  try {
    return await assertPeriodOpen(tx, { date }, 'jurnal', { ignoreLock: true });
  } catch (error) {
    const closed = error instanceof BusinessError && error.code === PERIOD_CLOSED ? await fiscalYearOn(tx, date) : null;
    if (!closed) throw error;
    return closed;
  }
}
