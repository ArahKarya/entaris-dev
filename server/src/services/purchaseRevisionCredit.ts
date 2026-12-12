// Supplier credit from a downward price revision (PR-8.P9, plan step 8 §2.4, owner decision #17).
// A revision that lowers a purchase invoice by more than its outstanding takes the outstanding to 0
// and turns the rest into a Supplier credit: a VendorDeposit Payment without a journal of its own
// (services/depositCredit.ts; the revision journal debits VENDOR_DEPOSIT with the Supplier), owned
// by purchase_invoice_revisions.credit_payment_id, plus a negative allocation row of the credit on
// the invoice (services/paymentAllocation.ts), so the invoice's active rows still sum to grand total
// minus outstanding.
//
// The credit is the over-settlement of the invoice. A cancel that takes settlement off the invoice
// (Pay cancel, Supplier deposit apply cancel) therefore takes the credit back first: an unused credit
// is released with a journal DR AP / CR VENDOR_DEPOSIT (the Supplier on both lines, in the revision
// journal family, so an invoice cancel voids it with the revision), its negative row is cancelled and
// the invoice reopens by the rest. A credit that is applied to an invoice or refunded cannot go back;
// while it stands, a cancel that would reopen the invoice beyond its grand total is refused
// PI_REVISION_CREDIT_ACTIVE (cancel the credit's use first), and so is the invoice cancel.
//
// Lock order (services/inventory/stockLocks.ts): the credit Payments are step 0 (lockRevisionCreditsInTx,
// after the cancelled payment's own claim and credits), the invoices 1a, then the account rows.

import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import type { CancelTrail } from '../utils/cancelClaim';
import { resolveJournalFiscalYear } from '../utils/periodGuard';
import { mappedAccount } from './systemAccounts';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { postJournal } from './ledger/postJournal';
import { sourceKeys } from './ledger/journalSource';
import { OUTSTANDING_TOLERANCE } from './salesInvoiceStatus';
import { releaseDepositCreditInTx } from './depositCredit';
import { cancelRevisionCreditAllocationInTx } from './paymentAllocation';

type Tx = Prisma.TransactionClient;

/** Error code (400): the invoice has a Supplier credit from a price revision that the action cannot take back. */
export const PI_REVISION_CREDIT_ACTIVE = 'PI_REVISION_CREDIT_ACTIVE';

/** An active Supplier credit of a price revision, read under its Payment lock. */
export interface RevisionCredit {
  paymentId: string;
  paymentNumber: string;
  /** The deposit account the credit sits on (its Payment account). */
  accountId: string;
  partyId: string;
  invoiceId: string;
  invoiceNumber: string;
  revisionSeq: number;
  amount: Decimal;
  /** Applied to an invoice or refunded: it cannot be released. */
  used: boolean;
}

/** Credits released for one invoice, and their sum (what the invoice does not reopen). */
export interface RevisionCreditRelease {
  invoiceId: string;
  credits: RevisionCredit[];
  amount: Decimal;
}

/**
 * Locks the active revision credits of the given purchase invoices (lock order step 0, in id order)
 * and returns them. A credit is active while its revision is Active and its Payment not Cancelled.
 */
export async function lockRevisionCreditsInTx(tx: Tx, invoiceIds: readonly string[]): Promise<RevisionCredit[]> {
  if (invoiceIds.length === 0) return [];
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM payments p
      JOIN purchase_invoice_revisions r ON r.credit_payment_id = p.id
     WHERE r.purchase_invoice_id IN (${Prisma.join([...invoiceIds])})
       AND r.status = 'Active' AND p.status <> 'Cancelled'
     ORDER BY p.id FOR UPDATE OF p`;
  if (locked.length === 0) return [];
  const rows = await tx.payment.findMany({
    where: { id: { in: locked.map((r) => r.id) } },
    select: {
      id: true, paymentNumber: true, accountId: true, partyId: true, amount: true, refundedAmount: true,
      depositApplications: { where: { isCancelled: false }, select: { id: true } },
      purchaseRevisionCredit: { select: { seq: true, purchaseInvoice: { select: { id: true, invoiceNumber: true } } } },
    },
    orderBy: { id: 'asc' },
  });
  return rows.map((p) => ({
    paymentId: p.id,
    paymentNumber: p.paymentNumber,
    accountId: p.accountId,
    partyId: p.partyId,
    invoiceId: p.purchaseRevisionCredit!.purchaseInvoice.id,
    invoiceNumber: p.purchaseRevisionCredit!.purchaseInvoice.invoiceNumber,
    revisionSeq: p.purchaseRevisionCredit!.seq,
    amount: new Decimal(p.amount.toString()),
    used: p.depositApplications.length > 0 || new Decimal(p.refundedAmount.toString()).gt(0),
  }));
}

const creditNumbers = (credits: readonly RevisionCredit[]) => credits.map((c) => c.paymentNumber).join(', ');

/**
 * Which credits a cancel that reopens invoices by `reopen` (invoice id -> amount) takes back, read
 * under the invoice locks (1a). Per invoice: every unused credit when the outstanding stays at or
 * above 0 after it (outstanding + reopen − credits); otherwise none. Refused PI_REVISION_CREDIT_ACTIVE
 * when what stays would put the outstanding above the grand total (a used credit, cancel its use first).
 */
export async function planRevisionCreditReleaseInTx(
  tx: Tx,
  credits: readonly RevisionCredit[],
  reopen: ReadonlyMap<string, Decimal>,
): Promise<RevisionCreditRelease[]> {
  const out: RevisionCreditRelease[] = [];
  for (const [invoiceId, amount] of reopen) {
    const own = credits.filter((c) => c.invoiceId === invoiceId);
    if (own.length === 0 || !amount.gt(0)) continue;
    const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { invoiceNumber: true, outstanding: true, grandTotal: true },
    });
    const outstanding = new Decimal(invoice.outstanding.toString());
    const unused = own.filter((c) => !c.used);
    const unusedSum = unused.reduce((s, c) => s.plus(c.amount), new Decimal(0));
    const release = unused.length > 0 && outstanding.plus(amount).minus(unusedSum).gte(OUTSTANDING_TOLERANCE.neg()) ? unused : [];
    const released = release.reduce((s, c) => s.plus(c.amount), new Decimal(0));
    if (outstanding.plus(amount).minus(released).gt(new Decimal(invoice.grandTotal.toString()).plus(OUTSTANDING_TOLERANCE))) {
      const kept = own.filter((c) => !release.includes(c));
      throw new BusinessError(
        `Invoice ${invoice.invoiceNumber} punya kredit Supplier dari revisi harga (${creditNumbers(kept)}) yang sudah dipakai atau di-refund. Batalkan penggunaan atau refund kredit itu terlebih dahulu.`,
        PI_REVISION_CREDIT_ACTIVE,
      );
    }
    if (release.length > 0) out.push({ invoiceId, credits: release, amount: released });
  }
  return out;
}

/** The account rows releaseRevisionCreditsInTx posts, for a caller that locks its accounts at once in id order. */
export async function revisionCreditAccountIds(tx: Tx, releases: readonly RevisionCreditRelease[]): Promise<string[]> {
  if (releases.length === 0) return [];
  const ap = await mappedAccount(tx, 'AP');
  return [ap.id, ...releases.flatMap((r) => r.credits.map((c) => c.accountId))];
}

/**
 * Releases the planned credits: per credit a journal DR AP / CR its deposit account (the Supplier on
 * both lines) dated today, its negative allocation row cancelled and its Payment released
 * (releaseDepositCreditInTx: cancelled, deposit counter down). Returns the released sum per invoice,
 * which the caller takes off the reopening. Call after the invoice locks; the journal locks AP and the
 * deposit account (step 4).
 */
export async function releaseRevisionCreditsInTx(
  tx: Tx,
  releases: readonly RevisionCreditRelease[],
  i: { userId: string; trail: CancelTrail },
): Promise<Map<string, Decimal>> {
  const byInvoice = new Map<string, Decimal>();
  if (releases.length === 0) return byInvoice;
  const now = new Date();
  const fy = await resolveJournalFiscalYear(tx, now);
  const ap = await mappedAccount(tx, 'AP');
  for (const release of releases) {
    for (const credit of release.credits) {
      const entryNumber = `JV-${credit.invoiceNumber}-REV-${credit.revisionSeq}-REL`;
      const description = `Pelepasan kredit Supplier ${credit.paymentNumber} (revisi harga ${credit.invoiceNumber})`;
      const amount = credit.amount.toFixed(2);
      await postJournal(tx, {
        date: now, narration: description, createdBy: i.userId, entryNumber,
        lines: [
          { accountId: ap.id, debit: amount, credit: '0', partyId: credit.partyId, description },
          { accountId: credit.accountId, debit: '0', credit: amount, partyId: credit.partyId, description },
        ],
        sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.purchaseRevision(credit.invoiceId, entryNumber),
        accountRule: DOCUMENT_RULE, partyRule: 'strict', expectFiscalYearId: fy.id,
      });
      await cancelRevisionCreditAllocationInTx(tx, credit.paymentId, i.trail);
      await releaseDepositCreditInTx(tx, credit.paymentId, { side: 'VENDOR', trail: i.trail });
    }
    byInvoice.set(release.invoiceId, release.amount);
  }
  return byInvoice;
}

/**
 * Refuses an action that needs the invoice free of revision credits (the invoice cancel): its
 * settlement holds the credit, so the payments and deposit applications go first, which releases it.
 */
export async function assertNoRevisionCreditInTx(tx: Tx, invoice: { id: string; invoiceNumber: string }): Promise<void> {
  const credits = await tx.purchaseInvoiceRevision.findMany({
    where: { purchaseInvoiceId: invoice.id, status: 'Active', creditPayment: { status: { not: 'Cancelled' } } },
    select: { creditPayment: { select: { paymentNumber: true } } },
  });
  if (credits.length === 0) return;
  throw new BusinessError(
    `Invoice ${invoice.invoiceNumber} punya kredit Supplier aktif dari revisi harga (${credits.map((c) => c.creditPayment!.paymentNumber).join(', ')}). Batalkan pembayaran dan alokasi uang muka Invoice ini terlebih dahulu; kredit yang belum dipakai ikut dilepas.`,
    PI_REVISION_CREDIT_ACTIVE,
  );
}
