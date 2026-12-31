import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

/** Error code: the deposit was partly refunded, so a full cancel would over-reverse it. */
export const DEPOSIT_CANCEL_REFUNDED = 'DEPOSIT_REFUNDED';

/**
 * Reject cancelling a customer or supplier deposit that has a refund. The cancel reverses the full
 * amount, so the deposit account, cash and party balance would end short by the refund.
 */
export function assertDepositNotRefunded(deposit: { refundedAmount: Prisma.Decimal | Decimal | number | string }) {
  if (new Decimal(deposit.refundedAmount.toString()).gt(0)) {
    throw new BusinessError(
      'Uang muka ini sudah di-refund sebagian, jadi tidak bisa dibatalkan. Sisa uang muka tetap bisa dipakai di Invoice atau di-refund.',
      DEPOSIT_CANCEL_REFUNDED,
    );
  }
}

/** Error code: the deposit is the credit of a sales return; the return's cancel handles it. */
export const DEPOSIT_CANCEL_SALES_RETURN = 'DEPOSIT_FROM_SALES_RETURN';

/**
 * Reject cancelling a customer deposit created by a sales return. It has no journal of its own
 * (the return journal credits the liability), so a deposit cancel would post a one-sided reversal
 * and the return cancel would later reduce the party balance a second time.
 */
export async function assertDepositNotFromSalesReturn(tx: Prisma.TransactionClient, depositId: string) {
  const salesReturn = await tx.salesReturn.findFirst({
    where: { customerDepositId: depositId },
    select: { returnNumber: true },
  });
  if (salesReturn) {
    throw new BusinessError(
      `Uang muka ini berasal dari Retur Penjualan ${salesReturn.returnNumber}. Batalkan retur tersebut; uang mukanya ikut dibatalkan.`,
      DEPOSIT_CANCEL_SALES_RETURN,
    );
  }
}

/** Error code: the deposit is the Supplier credit of a purchase return; the return's cancel releases it. */
export const DEPOSIT_CANCEL_PURCHASE_RETURN = 'DEPOSIT_FROM_PURCHASE_RETURN';

/**
 * Reject cancelling a supplier deposit that is the credit of a purchase return (services/vendorCredit.ts).
 * It has no journal of its own (the return journal debits Uang Muka Pembelian), so a deposit cancel
 * would find no journal and reverse the balances as for a legacy deposit, and the return cancel
 * would later release the same credit again.
 */
export async function assertDepositNotFromPurchaseReturn(tx: Prisma.TransactionClient, depositId: string) {
  const purchaseReturn = await tx.purchaseReturn.findFirst({
    where: { vendorDepositId: depositId },
    select: { returnNumber: true },
  });
  if (purchaseReturn) {
    throw new BusinessError(
      `Uang muka ini adalah kredit dari Retur Pembelian ${purchaseReturn.returnNumber}. Batalkan retur tersebut; kreditnya ikut dilepas.`,
      DEPOSIT_CANCEL_PURCHASE_RETURN,
    );
  }
}

/** Error code: the deposit is the credit of an overpaid Receive / Pay; cancelling that payment releases it. */
export const DEPOSIT_CANCEL_PAYMENT = 'DEPOSIT_FROM_PAYMENT';

/**
 * Reject cancelling a deposit that is the credit of an overpaid Receive or Pay (plan step 8 §2.4,
 * services/depositCredit.ts). It has no journal of its own (the payment's journal posts the deposit
 * line), so a deposit cancel would reverse balances no journal of its own posted, and the payment
 * cancel would later release the same credit again. A deposit a later decision made of the rest
 * (services/paymentRest.ts) goes back through that decision, or the undo of the repair run that made it.
 */
export async function assertDepositNotFromPayment(tx: Prisma.TransactionClient, depositId: string) {
  const deposit = await tx.payment.findUnique({
    where: { id: depositId },
    select: {
      sourcePayment: { select: { paymentNumber: true, paymentType: true } },
      resultOfRestDecisions: { where: { decision: 'deposit', cancelledAt: null }, select: { repairRunId: true }, take: 1 },
    },
  });
  const source = deposit?.sourcePayment;
  if (source && (source.paymentType === 'Receive' || source.paymentType === 'Pay')) {
    const decision = deposit.resultOfRestDecisions[0];
    if (decision) {
      throw new BusinessError(
        decision.repairRunId
          ? `Uang muka ini dibuat perbaikan data lama dari kelebihan bayar ${source.paymentNumber}. Minta operator meng-undo run perbaikannya, dengan persetujuan pemilik.`
          : `Uang muka ini dibuat dari keputusan atas kelebihan bayar ${source.paymentNumber}. Batalkan keputusan itu di Pembayaran, tab Kelebihan Bayar.`,
        DEPOSIT_CANCEL_PAYMENT,
      );
    }
    throw new BusinessError(
      `Uang muka ini adalah kelebihan bayar dari pembayaran ${source.paymentNumber}. Batalkan pembayaran tersebut; uang mukanya ikut dilepas.`,
      DEPOSIT_CANCEL_PAYMENT,
    );
  }
}

/** Error code: a legacy deposit without any journal; the party opening balance replaces it. */
export const DEPOSIT_LEGACY_NO_JOURNAL = 'DEPOSIT_LEGACY_NO_JOURNAL';

/**
 * Reject cancelling, from the deposit menu, a deposit of the old deposit screen's opening branch
 * that never had a journal (its balances were written straight to the accounts against opening
 * equity). Owner decision #22 (plan step 8): the accountant corrects it through the party's opening
 * balance, which replaces it (services/ledger/openingBalanceParty.ts).
 */
export function legacyDepositWithoutJournalError(paymentNumber: string): BusinessError {
  return new BusinessError(
    `Uang Muka ${paymentNumber} adalah data lama tanpa jurnal, jadi tidak bisa dibatalkan dari menu. Perbaiki lewat Saldo Awal pihaknya.`,
    DEPOSIT_LEGACY_NO_JOURNAL,
  );
}

/** Error code: the deposit is the Supplier credit of a downward price revision; a cancel of the invoice's settlement releases it. */
export const DEPOSIT_CANCEL_PURCHASE_REVISION = 'DEPOSIT_FROM_PURCHASE_REVISION';

/**
 * Reject cancelling a supplier deposit that is the credit of a price revision (PR-8.P9,
 * services/purchaseRevisionCredit.ts). It has no journal of its own (the revision journal debits
 * Uang Muka Pembelian) and a negative allocation row on the invoice: cancelling the Pay or deposit
 * application of that invoice releases it with its journal and row.
 */
export async function assertDepositNotFromRevision(tx: Prisma.TransactionClient, depositId: string) {
  const revision = await tx.purchaseInvoiceRevision.findFirst({
    where: { creditPaymentId: depositId },
    select: { purchaseInvoice: { select: { invoiceNumber: true } } },
  });
  if (revision) {
    throw new BusinessError(
      `Uang muka ini adalah kredit Supplier dari revisi harga Invoice ${revision.purchaseInvoice.invoiceNumber}. Batalkan pembayaran atau alokasi uang muka Invoice tersebut; kredit yang belum dipakai ikut dilepas.`,
      DEPOSIT_CANCEL_PURCHASE_REVISION,
    );
  }
}

/** Ledger narrations the deposit create paths have written, as `<prefix>: <paymentNumber>`. */
const DEPOSIT_NARRATION_PREFIXES: Record<'CustomerDeposit' | 'VendorDeposit', string[]> = {
  CustomerDeposit: ['Uang Muka Pelanggan', 'Saldo Awal Uang Muka Pelanggan'],
  VendorDeposit: ['Uang Muka Vendor', 'Saldo Awal Uang Muka Vendor', 'Uang Muka'],
};

/**
 * The create journal of a deposit whose payment.journalEntryId was never set (deposits posted
 * before the link was added on Apr 9 2026; the one-off backfill reached one database only).
 * Found by its number JV-<paymentNumber>, else through the deposit account ledger row with the
 * exact create narration, so refund, application and offset rows never match. A journal already
 * linked to another payment is skipped. Null when the deposit never had a journal.
 */
export async function findUnlinkedDepositJournal(
  tx: Prisma.TransactionClient,
  deposit: { id: string; paymentNumber: string; partyId: string; paymentType: 'CustomerDeposit' | 'VendorDeposit' },
) {
  const ownJournal = async (journalId: string) => {
    const journal = await tx.journalEntry.findUnique({ where: { id: journalId }, include: { items: true } });
    if (!journal) return null;
    const linked = await tx.payment.findUnique({ where: { journalEntryId: journal.id }, select: { id: true } });
    return linked && linked.id !== deposit.id ? null : journal;
  };

  const byNumber = await tx.journalEntry.findUnique({
    where: { entryNumber: `JV-${deposit.paymentNumber}` },
    select: { id: true },
  });
  if (byNumber) {
    const journal = await ownJournal(byNumber.id);
    if (journal) return journal;
  }

  const row = await tx.accountingLedgerEntry.findFirst({
    where: {
      referenceType: 'JournalEntry',
      partyId: deposit.partyId,
      description: { in: DEPOSIT_NARRATION_PREFIXES[deposit.paymentType].map((p) => `${p}: ${deposit.paymentNumber}`) },
    },
    select: { referenceId: true },
  });
  return row ? ownJournal(row.referenceId) : null;
}
