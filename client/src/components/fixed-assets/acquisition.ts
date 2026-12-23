/**
 * Acquisition of a fixed asset (E8-R4): where its cost comes from in the ledger, and the requests that
 * register an asset or confirm an old one. The server decides what may be registered; the checks here only
 * catch an unfinished form.
 */
import type { TFunction } from 'i18next';
import { ACTIVE_STATUS, type FixedAssetRow } from './types';

/** Sources offered in the form and the import; an asset from a Purchase Invoice is registered from that invoice. */
export const REGISTRATION_SOURCES = ['NEW_JOURNAL', 'LINK_JOURNAL', 'OPENING'] as const;
export type RegistrationSource = (typeof REGISTRATION_SOURCES)[number];
/** Sources an old asset can be confirmed as. */
export const CONFIRMATION_SOURCES = ['OPENING', 'LINK_JOURNAL'] as const satisfies readonly RegistrationSource[];
/** An asset registered before sources existed: its cost is not proven in the ledger yet. */
export const LEGACY_SOURCE = 'LEGACY';
/** The cost is in a Purchase Invoice with a line on the asset account. */
export const PURCHASE_INVOICE_SOURCE = 'LINK_PI';
/** Every source an asset can have. */
export const KNOWN_SOURCES = ['NEW_JOURNAL', 'LINK_JOURNAL', PURCHASE_INVOICE_SOURCE, 'OPENING', LEGACY_SOURCE] as const;

/** What a Purchase Invoice booked to one fixed asset account, to register an asset from. */
export interface PurchaseInvoiceSource {
  invoiceId: string;
  invoiceNumber: string;
  /** Business day of the invoice, 'YYYY-MM-DD'. */
  day: string;
  assetAccountId: string;
  /** What no asset has been registered for yet. */
  left: number;
  /** The line's name; empty when several lines share the account. */
  itemName: string;
}

export const CLOSED_MONTHS_DECISIONS = ['IN_OPENING', 'ARREARS'] as const;
export type ClosedMonthsDecision = (typeof CLOSED_MONTHS_DECISIONS)[number];

export const isOneOf = <T extends string>(values: readonly T[], v: unknown): v is T => values.some((x) => x === v);

export const sourceLabel = (t: TFunction<'finance'>, source: string): string =>
  isOneOf(KNOWN_SOURCES, source) ? t(`assetAcquisition.sources.${source}`) : source;

/** Must be confirmed before it can be disposed of (the server refuses with ASSET_LEGACY_UNCONFIRMED). */
export const needsConfirmation = (a: Pick<FixedAssetRow, 'status' | 'acquisitionSource'>): boolean =>
  a.status === ACTIVE_STATUS && a.acquisitionSource === LEGACY_SOURCE;

/** The source with what belongs to it; in an import it holds for the whole file. */
export interface SourceValue {
  source: RegistrationSource | '';
  counterAccountId: string;
  journalId: string;
  /** OPENING: whether the ledger holds the asset already. Never assumed, a wrong answer records it twice. */
  openingJournal: 'POST' | 'IN_GL' | '';
}

export const EMPTY_SOURCE: SourceValue = { source: '', counterAccountId: '', journalId: '', openingJournal: '' };

export type SourceErrors = Partial<Record<keyof SourceValue, string>>;

export function sourceErrors(t: TFunction<'finance'>, v: SourceValue): SourceErrors {
  if (!v.source) return { source: t('assetAcquisition.errors.source') };
  if (v.source === 'NEW_JOURNAL' && !v.counterAccountId) return { counterAccountId: t('assetAcquisition.errors.counterAccount') };
  if (v.source === 'LINK_JOURNAL' && !v.journalId) return { journalId: t('assetAcquisition.errors.journal') };
  if (v.source === 'OPENING' && !v.openingJournal) return { openingJournal: t('assetAcquisition.errors.openingJournal') };
  return {};
}

/** Request fields of the source; only those the source uses, the server refuses the others. */
export function sourcePayload(v: SourceValue) {
  return {
    acquisitionSource: v.source,
    ...(v.source === 'NEW_JOURNAL' ? { counterAccountId: v.counterAccountId } : {}),
    ...(v.source === 'LINK_JOURNAL' ? { acquisitionJournalEntryId: v.journalId } : {}),
    ...(v.source === 'OPENING' ? { alreadyInGl: v.openingJournal === 'IN_GL' } : {}),
  };
}

// ---- questions of the server ----

/** 409: months of the schedule are in a closed year or before the cut-over date; needs closedMonths. */
export const CLOSED_MONTHS_UNDECIDED = 'CLOSED_MONTHS_UNDECIDED';
/** 409: the asset account holds an unregistered balance that large; needs confirmNotInGl. */
export const OPENING_MAY_DUPLICATE = 'OPENING_MAY_DUPLICATE';
/** 400: an old asset has value left but no month to spread it over; needs remainingMonths. */
export const OPENING_REMAINING_MONTHS_REQUIRED = 'OPENING_REMAINING_MONTHS_REQUIRED';

export type QuestionCode = typeof CLOSED_MONTHS_UNDECIDED | typeof OPENING_MAY_DUPLICATE | typeof OPENING_REMAINING_MONTHS_REQUIRED;

export interface Answer {
  closedMonths: ClosedMonthsDecision | '';
  /** With IN_OPENING, when the ledger was charged another amount than the schedule. */
  accumulated: number | null;
  /** Months left, as typed. */
  months: string;
  confirmed: boolean;
}

export const NO_ANSWER: Answer = { closedMonths: '', accumulated: null, months: '', confirmed: false };

/** Request fields that answer the questions `codes`, all of them together; nothing without one. */
export function answerPayload(codes: readonly QuestionCode[], a: Answer) {
  const isOpening = codes.includes(CLOSED_MONTHS_UNDECIDED) && a.closedMonths === 'IN_OPENING';
  const takesMonths = isOpening || codes.includes(OPENING_REMAINING_MONTHS_REQUIRED);
  return {
    ...(codes.includes(OPENING_MAY_DUPLICATE) ? { confirmNotInGl: a.confirmed } : {}),
    ...(codes.includes(CLOSED_MONTHS_UNDECIDED) && a.closedMonths ? { closedMonths: a.closedMonths } : {}),
    ...(isOpening && a.accumulated !== null ? { openingAccumulated: a.accumulated } : {}),
    ...(takesMonths && a.months ? { remainingMonths: Number(a.months) } : {}),
  };
}

export function isAnswered(code: QuestionCode, a: Answer): boolean {
  if (code === OPENING_MAY_DUPLICATE) return a.confirmed;
  if (code === OPENING_REMAINING_MONTHS_REQUIRED) return Number(a.months) >= 1;
  return a.closedMonths !== '';
}
