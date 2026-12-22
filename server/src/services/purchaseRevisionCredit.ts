// Supplier credit from a downward price revision (PR-8.P9, plan step 8 §2.4, owner decision #17).
// A revision that lowers a purchase invoice by more than its outstanding takes the outstanding to 0
// and turns the rest into a Supplier credit: a VendorDeposit Payment without a journal of its own
// (services/depositCredit.ts; the revision journal debits VENDOR_DEPOSIT with the Supplier), owned
// by purchase_invoice_revisions.credit_payment_id, plus a negative allocation row of the credit on
// the invoice (services/paymentAllocation.ts), so the invoice's active rows still sum to grand total
// minus outstanding.
//
// The credit is the over-settlement of the invoice. A cancel that takes settlement off the invoice
// (Pay cancel, Supplier deposit apply cancel) takes the credit back only as far as the invoice would
// otherwise reopen beyond its grand total: need = outstanding + reopening − grand total. Unused
// credits are released, smallest first, up to that need, the last one in part when it is bigger than
// what is left (its Payment amount goes down, a positive row of the part beside its negative row),
// each with a journal DR AP / CR VENDOR_DEPOSIT for what is released (the Supplier on both lines, in
// the revision journal family, so an invoice cancel voids it with the revision), and the invoice
// reopens by the rest. A cancel that fits within the grand total leaves every credit as it is: the
// Supplier keeps it in Uang Muka Pembelian. A credit that is applied to an invoice or refunded cannot
// go back; when the unused credits fall short of the need, the cancel is refused
// PI_REVISION_CREDIT_ACTIVE (cancel the credit's use first), and so is the invoice cancel and a
// refund of a Pay that would reopen it beyond its grand total. Plan §2.4 refused every such cancel
// and released the credit by hand; there is no standalone release (the deposit menu refuses the
// credit, DEPOSIT_FROM_PURCHASE_REVISION), so the release the grand total forces happens here
// (a deviation from plan §2.4).
//
// Lock order (services/inventory/stockLocks.ts): the credit Payments are step 0 (lockRevisionCreditsInTx,
// after the cancelled payment's own claim and credits), the invoices 1a, then the account rows.

import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import type { CancelTrail } from '../utils/cancelClaim';
import { resolveJournalFiscalYear } from '../utils/periodGuard';
import { businessDateValue } from '../utils/businessDate';
import { mappedAccount } from './systemAccounts';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { postJournal } from './ledger/postJournal';
import { sourceKeys } from './ledger/journalSource';
import { releaseDepositCreditInTx } from './depositCredit';
import { cancelRevisionCreditAllocationInTx, recordRevisionCreditPartReleaseInTx } from './paymentAllocation';

type Tx = Prisma.TransactionClient;

/** Error code (400): the invoice has a Supplier credit from a price revision that the action cannot take back. */
export const PI_REVISION_CREDIT_ACTIVE = 'PI_REVISION_CREDIT_ACTIVE';
/** Error code (409): a revision made a credit on the invoice while the cancel ran; run the cancel again. */
export const PI_REVISION_CREDIT_RACE = 'PI_REVISION_CREDIT_RACE';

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

/** What a cancel releases of one credit: all of it, or a part when the need is smaller. */
export interface RevisionCreditPart {
  credit: RevisionCredit;
  amount: Decimal;
}

/** Credits released for one invoice, and their sum (what the invoice does not reopen). */
export interface RevisionCreditRelease {
  invoiceId: string;
  parts: RevisionCreditPart[];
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
 * under the invoice locks (1a). Per invoice only what the grand total forces is released:
 * need = outstanding + reopen − grand total (amounts exact to 2 dp, no tolerance). Unused credits
 * cover it smallest first, the last one in part when it is bigger than what is left; with no need
 * no credit moves. Refused PI_REVISION_CREDIT_ACTIVE when the unused credits fall short of the need
 * (only a used credit can hold the rest: cancel its use first), and PI_REVISION_CREDIT_RACE (409)
 * when the invoice has a credit the caller did not lock (a revision committed between the credit
 * lock and the invoice lock: run the cancel again).
 */
export async function planRevisionCreditReleaseInTx(
  tx: Tx,
  credits: readonly RevisionCredit[],
  reopen: ReadonlyMap<string, Decimal>,
): Promise<RevisionCreditRelease[]> {
  const out: RevisionCreditRelease[] = [];
  for (const [invoiceId, amount] of reopen) {
    if (!amount.gt(0)) continue;
    const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { invoiceNumber: true, outstanding: true, grandTotal: true },
    });
    await assertCreditsLocked(tx, { id: invoiceId, invoiceNumber: invoice.invoiceNumber }, credits);
    const own = credits.filter((c) => c.invoiceId === invoiceId);
    if (own.length === 0) continue;
    const need = new Decimal(invoice.outstanding.toString()).plus(amount).minus(invoice.grandTotal.toString());
    if (!need.gt(0)) continue;
    let left = need;
    const parts: RevisionCreditPart[] = [];
    for (const credit of own.filter((c) => !c.used).sort((a, b) => a.amount.comparedTo(b.amount) || a.paymentId.localeCompare(b.paymentId))) {
      if (!left.gt(0)) break;
      const part = Decimal.min(credit.amount, left);
      parts.push({ credit, amount: part });
      left = left.minus(part);
    }
    if (left.gt(0)) {
      const kept = own.filter((c) => c.used);
      throw new BusinessError(
        `Invoice ${invoice.invoiceNumber} punya kredit Supplier dari revisi harga (${creditNumbers(kept)}) yang sudah dipakai atau di-refund. Batalkan penggunaan atau refund kredit itu terlebih dahulu.`,
        PI_REVISION_CREDIT_ACTIVE,
      );
    }
    out.push({ invoiceId, parts, amount: need });
  }
  return out;
}

/**
 * Refuses (409, retryable) when the invoice (locked by the caller) has an active revision credit
 * that is not among the locked ones. A credit is made only under the invoice lock, so this read is complete; it cannot
 * be locked now (step 0 comes before the invoice), so the cancel is run again.
 */
async function assertCreditsLocked(
  tx: Tx,
  invoice: { id: string; invoiceNumber: string },
  credits: readonly RevisionCredit[],
): Promise<void> {
  const active = await tx.purchaseInvoiceRevision.findMany({
    where: { purchaseInvoiceId: invoice.id, status: 'Active', creditPayment: { status: { not: 'Cancelled' } } },
    select: { creditPaymentId: true },
  });
  const locked = new Set(credits.map((c) => c.paymentId));
  if (active.every((r) => r.creditPaymentId === null || locked.has(r.creditPaymentId))) return;
  throw new BusinessError(
    `Harga Invoice ${invoice.invoiceNumber} baru saja direvisi dan menghasilkan kredit Supplier. Ulangi pembatalan.`,
    PI_REVISION_CREDIT_RACE,
    409,
  );
}

/** The account rows releaseRevisionCreditsInTx posts, for a caller that locks its accounts at once in id order. */
export async function revisionCreditAccountIds(tx: Tx, releases: readonly RevisionCreditRelease[]): Promise<string[]> {
  if (releases.length === 0) return [];
  const ap = await mappedAccount(tx, 'AP');
  return [ap.id, ...releases.flatMap((r) => r.parts.map((p) => p.credit.accountId))];
}

/**
 * Releases the planned credits: per credit a journal DR AP / CR its deposit account (the Supplier on
 * both lines) dated today for what is released; a whole credit has its rows cancelled and its Payment
 * released (releaseDepositCreditInTx: cancelled, deposit counter down), a part gets a positive row and
 * its Payment amount and the counter go down by it. Returns the released sum per invoice, which the
 * caller takes off the reopening. Call after the invoice locks; the journal locks AP and the deposit
 * account (step 4).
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
    for (const { credit, amount: released } of release.parts) {
      const whole = released.equals(credit.amount);
      const entryNumber = await releaseEntryNumber(tx, credit);
      const description = whole
        ? `Pelepasan kredit Supplier ${credit.paymentNumber} (revisi harga ${credit.invoiceNumber})`
        : `Pelepasan sebagian kredit Supplier ${credit.paymentNumber} (revisi harga ${credit.invoiceNumber})`;
      const amount = released.toFixed(2);
      await postJournal(tx, {
        date: now, narration: description, createdBy: i.userId, entryNumber,
        lines: [
          { accountId: ap.id, debit: amount, credit: '0', partyId: credit.partyId, description },
          { accountId: credit.accountId, debit: '0', credit: amount, partyId: credit.partyId, description },
        ],
        sourceType: 'SYSTEM_DOC', sourceKey: sourceKeys.purchaseRevision(credit.invoiceId, entryNumber),
        accountRule: DOCUMENT_RULE, partyRule: 'strict', expectFiscalYearId: fy.id,
      });
      if (whole) {
        await cancelRevisionCreditAllocationInTx(tx, credit.paymentId, i.trail, now);
        await releaseDepositCreditInTx(tx, credit.paymentId, { side: 'VENDOR', trail: i.trail });
      } else {
        await recordRevisionCreditPartReleaseInTx(tx, { creditPaymentId: credit.paymentId, invoiceId: credit.invoiceId, amount: released, allocationDate: businessDateValue(now) });
        await releaseDepositCreditInTx(tx, credit.paymentId, { side: 'VENDOR', trail: i.trail, part: released });
      }
    }
    byInvoice.set(release.invoiceId, release.amount);
  }
  return byInvoice;
}

/** JV-<invoice>-REV-<seq>-REL for the first release of the credit, then -REL-2, -REL-3 for later parts. */
async function releaseEntryNumber(tx: Tx, credit: RevisionCredit): Promise<string> {
  const base = `JV-${credit.invoiceNumber}-REV-${credit.revisionSeq}-REL`;
  const earlier = await tx.journalEntry.count({
    where: { OR: [{ entryNumber: base }, { entryNumber: { startsWith: `${base}-` } }] },
  });
  return earlier === 0 ? base : `${base}-${earlier + 1}`;
}

/**
 * Refuses a refund of a Pay that would reopen the invoice (locked by the caller) beyond its grand
 * total because a revision credit holds the rest of the over-settlement: the refund takes at most
 * grand total − outstanding from this invoice; the rest is the credit's (refund it from the
 * deposit menu), or cancel the Pay, which releases what an unused credit must give back.
 */
export async function assertRefundWithinRevisionCreditInTx(tx: Tx, invoiceId: string, reopen: Decimal): Promise<void> {
  // The lock setPurchaseInvoiceOutstandingInTx takes next, taken here so the read below holds.
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`;
  const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: { invoiceNumber: true, outstanding: true, grandTotal: true },
  });
  const room = new Decimal(invoice.grandTotal.toString()).minus(invoice.outstanding.toString());
  if (!reopen.gt(room)) return;
  const credits = await tx.purchaseInvoiceRevision.findMany({
    where: { purchaseInvoiceId: invoiceId, status: 'Active', creditPayment: { status: { not: 'Cancelled' } } },
    select: { creditPayment: { select: { paymentNumber: true } } },
  });
  if (credits.length === 0) return;
  throw new BusinessError(
    `Invoice ${invoice.invoiceNumber} punya kredit Supplier dari revisi harga (${credits.map((c) => c.creditPayment!.paymentNumber).join(', ')}). Refund dari pembayaran ini untuk Invoice tersebut paling banyak Rp ${room.toFixed(2)}; sisanya refund lewat kredit itu di menu Uang Muka Pembelian, atau batalkan pembayarannya (kredit yang belum dipakai ikut dilepas).`,
    PI_REVISION_CREDIT_ACTIVE,
  );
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
