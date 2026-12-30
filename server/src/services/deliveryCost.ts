// The cost journal of a delivery note (rules 10 and 13; plan section 1.2). One writer: ensureNoteCostInTx.
// Until lane L1 fills the functions, the Invoice posts the cost as before and nothing here posts.
import type { Prisma } from '@prisma/client';
import type { SystemAccountRole } from '../types/systemAccounts';
import type { CancelTrail } from '../utils/cancelClaim';
import { mappedAccount } from './systemAccounts';

type Tx = Prisma.TransactionClient;

export const NOTE_TYPES = ['SALES', 'SAMPLE', 'DONATION', 'REPLACEMENT', 'CONSIGNMENT_RETURN'] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

/** Which path posted the cost of a note (delivery_orders.cost_posted_by); NULL = not posted yet. */
export type CostPostedBy = 'NOTE' | 'TRANSITION' | 'BILLING' | 'INVOICE' | 'ZERO';

/** The account each note type debits for its cost, by role. */
export const NOTE_COST_ROLE = {
  SALES: 'COGS',
  SAMPLE: 'SAMPLE_EXPENSE',
  DONATION: 'DONATION_EXPENSE',
  REPLACEMENT: 'REPLACEMENT_EXPENSE',
  CONSIGNMENT_RETURN: 'COGS',
} as const satisfies Record<NoteType, SystemAccountRole>;

/** Only a sales note becomes an Invoice. */
export const isBillableNote = (type: NoteType): boolean => type === 'SALES';

/** Goods given away: the note carries the VAT itself (services/vat/freeGoodsVat.ts). */
export const isFreeGoodsNote = (type: NoteType): boolean => type === 'SAMPLE' || type === 'DONATION' || type === 'REPLACEMENT';

/**
 * Display number of the cost journal; its identity is sourceKeys.deliveryCost(noteId). Pass it through
 * documentJournalNumber (utils/documentNumber.ts), since a voided journal keeps its number.
 */
export const noteCostJournalBase = (type: NoteType, doNumber: string): string =>
  (NOTE_COST_ROLE[type] === 'COGS' ? `JV-COGS-${doNumber}` : `JV-${doNumber}`);

export interface EnsureNoteCostInput {
  by: Exclude<CostPostedBy, 'INVOICE' | 'ZERO'>;
  actorId: string;
  /** YYYY-MM-DD; default the note date. */
  day?: string;
  /** Another debit account than the note type's (retained earnings, for a year whose deadline passed). */
  contraAccountId?: string;
}

/**
 * Posts the cost of a note once: -value_delta of its active movements that have no journal of their own.
 * No journal when the cost is 0 (cost_posted_by ZERO) or already posted. Stub (L1): posts nothing.
 */
export async function ensureNoteCostInTx(_tx: Tx, _noteId: string, _input: EnsureNoteCostInput): Promise<{ journalId: string | null }> {
  return { journalId: null };
}

/** Voids the note's cost journal and clears its stamp. Stub (L1): no-op. */
export async function voidNoteCostInTx(_tx: Tx, _noteId: string, _trail: CancelTrail | undefined): Promise<void> {}

/**
 * Takes the cost off an old Invoice: voids JV-COGS-<invoice>, clears the INVOICE stamp and returns the ids of
 * its notes, whose own cost the caller then posts. Stub (L1): nothing to release.
 */
export async function releaseInvoiceCostInTx(_tx: Tx, _invoiceId: string, _trail: CancelTrail | undefined): Promise<string[]> {
  return [];
}

/** Account the cost of the note was debited to; a return credits it. Stub (L1): cost of goods sold, as today. */
export async function noteCostAccount(tx: Tx, _noteId: string): Promise<string> {
  return (await mappedAccount(tx, NOTE_COST_ROLE.SALES)).id;
}
