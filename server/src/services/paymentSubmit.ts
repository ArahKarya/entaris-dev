import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { updateAccountBalance, recalcPartyOutstanding } from '../utils/accountBalance';
import { assertPartySideLocked } from './ledger/partySides';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { systemAccounts } from './systemAccounts';
import { logger } from '../lib/logger';
import { OUTSTANDING_TOLERANCE, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { businessDateValue, businessDayOf } from '../utils/businessDate';
import { setOpeningBalanceInTx } from './ledger/openingBalance';
import { consumePartyOpening, isOpeningAllocation, paymentOpeningSide, restorePartyOpening } from './ledger/partyOpeningConsumption';
import {
  assertPostableAccounts,
  loadAllowedRoleAccounts,
  PAYMENT_ACCOUNT_RULE,
  PAYMENT_SPLIT_RECEIVE_DEBIT_RULE,
  PAYMENT_SPLIT_RULE,
} from './ledger/accountGuard';

type Tx = Prisma.TransactionClient;

export type PaymentType =
  | 'Receive'
  | 'Pay'
  | 'VendorDeposit'
  | 'CustomerDeposit'
  | 'VendorRefund'
  | 'CustomerRefund';

export interface PaymentSplit {
  accountId: string;
  amount: number;
  notes?: string | null;
}

export interface SubmitPaymentInput {
  date: string;
  partyId: string;
  paymentType: PaymentType;
  accountId: string;
  amount: number;
  splits?: PaymentSplit[] | null;
  referenceNo?: string | null;
  notes?: string | null;
  isOpeningBalance?: boolean;
  refundSourcePaymentId?: string | null;
  salesOrderId?: string | null;
  proformaInvoiceId?: string | null;
}

/** Error code: the payment account (body.accountId) is not mapped to CASH. */
export const PAYMENT_ACCOUNT_NOT_CASH = 'PAYMENT_ACCOUNT_NOT_CASH';
/** Error code: no split of a Receive/Pay is a cash or bank account. */
export const PAYMENT_SPLIT_NO_CASH = 'PAYMENT_SPLIT_NO_CASH';
/** Error code: a Receive/Pay with splits names a payment account that is not one of its cash splits. */
export const PAYMENT_ACCOUNT_NOT_SPLIT = 'PAYMENT_ACCOUNT_NOT_SPLIT';

/**
 * The given accounts mapped to CASH now, matched by account id (never by number prefix: 1.1.10 is
 * not a cash account just because 1.1.1 is, plan step 8 §2.9). Read through the caller's transaction.
 */
async function cashAccountIdsOf(tx: Tx, accountIds: readonly string[]): Promise<Set<string>> {
  const roles = await loadAllowedRoleAccounts(tx, [PAYMENT_SPLIT_RULE]);
  return new Set(accountIds.filter((id) => roles.get(id)?.includes('CASH')));
}

/**
 * The payment account (body.accountId) of every payment type: mapped to CASH by id
 * (PAYMENT_ACCOUNT_NOT_CASH), then PAYMENT_ACCOUNT_RULE for an active detail account.
 */
async function assertPaymentAccount(tx: Tx, accountId: string): Promise<void> {
  if (!(await cashAccountIdsOf(tx, [accountId])).has(accountId)) {
    throw new BusinessError('Akun yang dipilih bukan akun kas/bank.', PAYMENT_ACCOUNT_NOT_CASH);
  }
  await assertPostableAccounts(tx, [accountId], PAYMENT_ACCOUNT_RULE);
}

/**
 * Split accounts of a Receive/Pay (E5-R4, owner decision #11): every split passes
 * PAYMENT_SPLIT_RULE (cash, or an active detail expense or revenue account; never a control, tax,
 * group or inactive account) and at least one split is a cash account. Every Receive split is a
 * debit, so it may also take the withheld tax account 1.5.4 (PPh 23 the Customer withholds); a Pay
 * split is a credit and may not. The payment account must be one of the cash splits: the Kas & Bank
 * ledger and the legacy no-journal cancel read Payment.accountId, so it has to be an account the
 * journal touches.
 */
async function assertSplitAccounts(
  tx: Tx,
  paymentType: PaymentType,
  accountIds: readonly string[],
  paymentAccountId: string,
): Promise<void> {
  const rule = paymentType === 'Receive' ? PAYMENT_SPLIT_RECEIVE_DEBIT_RULE : PAYMENT_SPLIT_RULE;
  await assertPostableAccounts(tx, accountIds, rule);
  const cashIds = await cashAccountIdsOf(tx, accountIds);
  if (cashIds.size === 0) {
    throw new BusinessError('Minimal satu split pembayaran harus akun Kas & Bank.', PAYMENT_SPLIT_NO_CASH);
  }
  if (!cashIds.has(paymentAccountId)) {
    throw new BusinessError('Akun pembayaran harus salah satu split akun Kas & Bank.', PAYMENT_ACCOUNT_NOT_SPLIT);
  }
}

/** A refund dated before the business day of the payment it reverses (plan step 8 §2.6). */
export const REFUND_BEFORE_SOURCE = 'REFUND_BEFORE_SOURCE';

/**
 * Submit a payment. Journal by paymentType:
 *   - VendorDeposit:   DR Uang Muka Vendor / CR Kas
 *   - CustomerDeposit: DR Kas / CR Uang Muka Pelanggan
 *   - an opening deposit (isOpeningBalance) goes to the opening balance service instead: dated on
 *     the cut-over date (another date is OPENING_DATE_MISMATCH), keyed per party, and it replaces
 *     the party's earlier opening deposit of that kind instead of adding to it
 *   - VendorRefund:    DR Bank / CR Hutang Usaha — supplier returns money;
 *                      optionally against a source Pay (source_payment_id): negative
 *                      allocation rows of the refund reopen its invoices first, then give
 *                      back what it took from the opening; the source rows stay as they are
 *   - CustomerRefund:  DR Piutang Usaha / CR Bank — we return money to customer
 *                      (against a source Receive the same way as VendorRefund)
 *   - Receive:         DR Kas (multi-split) / CR Piutang Usaha — auto-allocate
 *                      to oldest open sales invoices
 *   - Pay:             DR Hutang Usaha / CR Kas (multi-split) — auto-allocate
 *                      to oldest open purchase invoices
 * Receive/Pay return the unallocated remainder: it takes the party's opening on the payment's side
 * (an Opening* allocation, services/ledger/partyOpeningConsumption.ts); what is left is logged as
 * an overpayment.
 */
export async function submitPaymentInTx(
  tx: Tx,
  body: SubmitPaymentInput,
  userId: string,
): Promise<{ payment: Awaited<ReturnType<Tx['payment']['create']>>; party: Awaited<ReturnType<Tx['party']['findUnique']>>; unallocatedAmount: number }> {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');

  const isOpeningDeposit =
    body.isOpeningBalance === true &&
    (body.paymentType === 'VendorDeposit' || body.paymentType === 'CustomerDeposit');
  if (isOpeningDeposit) return submitOpeningDepositInTx(tx, body, parsedDate, userId);

  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);
  const bankAccount = await tx.account.findUnique({ where: { id: body.accountId } });
  if (!bankAccount) throw new BusinessError('Akun kas/bank tidak ditemukan.');
  await assertPaymentAccount(tx, body.accountId);

  const party = await tx.party.findUnique({ where: { id: body.partyId } });
  if (!party) throw new BusinessError('Data mitra tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Mitra sudah tidak aktif.');

  const proformaInvoiceId = await proformaTagOf(tx, body);

  // A Pay locks the Supplier's open invoices (step 1a, services/inventory/stockLocks.ts) before its
  // PAY number and the AP account row. A purchase return, invoice cancel or price revision holds its
  // invoice row and then takes a PAY number or posts to AP; a Pay that took those first and the
  // invoices last could deadlock against it (40P01).
  if (body.paymentType === 'Pay') await lockOpenPurchaseInvoices(tx, body.partyId);

  const paymentNumber = await generateDocumentNumber(tx, 'PAY', parsedDate, fiscalYear.id);
  const numAmount = body.amount;

  const resolvedAccountId = body.accountId;

  const payment = await tx.payment.create({
    data: {
      paymentNumber,
      date: parsedDate,
      partyId: body.partyId,
      paymentType: body.paymentType,
      accountId: resolvedAccountId,
      amount: numAmount,
      status: 'Submitted',
      referenceNo: body.referenceNo || null,
      notes: body.notes || null,
      // Tag SO hanya untuk CustomerDeposit (uang muka pesanan).
      salesOrderId: body.paymentType === 'CustomerDeposit' ? (body.salesOrderId ?? null) : null,
      proformaInvoiceId,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
    },
  });

  // VendorDeposit
  if (body.paymentType === 'VendorDeposit') {
    if (party.partyType !== 'Supplier' && party.partyType !== 'Both') {
      throw new BusinessError('Uang muka hanya dapat dibuat untuk Supplier.');
    }
    const depositAccount = await systemAccounts.getAccount('VENDOR_DEPOSIT');
    const creditAccountId = body.accountId;
    const narrationPrefix = 'Uang Muka Vendor';

    const jvNumber = `JV-${paymentNumber}`;
    const existingJV = await tx.journalEntry.findUnique({ where: { entryNumber: jvNumber } });
    if (existingJV) throw new BusinessError(`Nomor jurnal ${jvNumber} sudah ada. Silakan coba lagi.`);

    const journalEntry = await tx.journalEntry.create({
      data: {
        entryNumber: jvNumber,
        date: parsedDate,
        narration: `${narrationPrefix}: ${paymentNumber} - ${party.name}`,
        status: 'Submitted',
        fiscalYearId: fiscalYear.id,
        createdBy: userId,
        submittedAt: new Date(),
        items: {
          create: [
            { accountId: depositAccount.id, partyId: body.partyId, debit: numAmount, credit: 0, description: `${narrationPrefix}: ${paymentNumber}` },
            { accountId: creditAccountId, debit: 0, credit: numAmount, description: `${narrationPrefix}: ${paymentNumber}` },
          ],
        },
      },
    });

    await tx.accountingLedgerEntry.createMany({
      data: [
        { date: parsedDate, accountId: depositAccount.id, partyId: body.partyId, debit: numAmount, credit: 0, referenceType: 'JournalEntry', referenceId: journalEntry.id, description: `${narrationPrefix}: ${paymentNumber}`, fiscalYearId: fiscalYear.id },
        { date: parsedDate, accountId: creditAccountId, debit: 0, credit: numAmount, referenceType: 'JournalEntry', referenceId: journalEntry.id, description: `${narrationPrefix}: ${paymentNumber}`, fiscalYearId: fiscalYear.id },
      ],
    });

    await updateAccountBalance(tx, depositAccount.id, numAmount, 0);
    await updateAccountBalance(tx, creditAccountId, 0, numAmount);

    await assertPartySideLocked(tx, body.partyId, 'PAYABLE');
    await tx.party.update({
      where: { id: body.partyId },
      data: { depositBalance: { increment: numAmount } },
    });

    await tx.payment.update({ where: { id: payment.id }, data: { journalEntryId: journalEntry.id } });
    return { payment, party, unallocatedAmount: 0 };
  }

  // CustomerDeposit
  if (body.paymentType === 'CustomerDeposit') {
    if (party.partyType !== 'Customer' && party.partyType !== 'Both') {
      throw new BusinessError('Uang muka customer hanya dapat dibuat untuk Customer.');
    }
    const depositAccount = await systemAccounts.getAccount('CUSTOMER_DEPOSIT');
    const debitAccountId = body.accountId;
    const narrationPrefix = 'Uang Muka Pelanggan';

    const jvNumber = `JV-${paymentNumber}`;
    const existingJV = await tx.journalEntry.findUnique({ where: { entryNumber: jvNumber } });
    if (existingJV) throw new BusinessError(`Nomor jurnal ${jvNumber} sudah ada. Silakan coba lagi.`);

    const journalEntry = await tx.journalEntry.create({
      data: {
        entryNumber: jvNumber,
        date: parsedDate,
        narration: `${narrationPrefix}: ${paymentNumber} - ${party.name}`,
        status: 'Submitted',
        fiscalYearId: fiscalYear.id,
        createdBy: userId,
        submittedAt: new Date(),
        items: {
          create: [
            { accountId: debitAccountId, debit: numAmount, credit: 0, description: `${narrationPrefix}: ${paymentNumber}` },
            { accountId: depositAccount.id, partyId: body.partyId, debit: 0, credit: numAmount, description: `${narrationPrefix}: ${paymentNumber}` },
          ],
        },
      },
    });

    await tx.accountingLedgerEntry.createMany({
      data: [
        { date: parsedDate, accountId: debitAccountId, debit: numAmount, credit: 0, referenceType: 'JournalEntry', referenceId: journalEntry.id, description: `${narrationPrefix}: ${paymentNumber}`, fiscalYearId: fiscalYear.id },
        { date: parsedDate, accountId: depositAccount.id, partyId: body.partyId, debit: 0, credit: numAmount, referenceType: 'JournalEntry', referenceId: journalEntry.id, description: `${narrationPrefix}: ${paymentNumber}`, fiscalYearId: fiscalYear.id },
      ],
    });

    await updateAccountBalance(tx, debitAccountId, numAmount, 0);
    await updateAccountBalance(tx, depositAccount.id, 0, numAmount);

    await assertPartySideLocked(tx, body.partyId, 'RECEIVABLE');
    await tx.party.update({
      where: { id: body.partyId },
      data: { customerDepositBalance: { increment: numAmount } },
    });

    await tx.payment.update({ where: { id: payment.id }, data: { journalEntryId: journalEntry.id } });
    return { payment, party, unallocatedAmount: 0 };
  }

  // VendorRefund / CustomerRefund
  if (body.paymentType === 'VendorRefund' || body.paymentType === 'CustomerRefund') {
    const isVendorRefund = body.paymentType === 'VendorRefund';
    if (isVendorRefund && party.partyType !== 'Supplier' && party.partyType !== 'Both') {
      throw new BusinessError('Refund supplier hanya berlaku untuk Supplier.');
    }
    if (!isVendorRefund && party.partyType !== 'Customer' && party.partyType !== 'Both') {
      throw new BusinessError('Refund customer hanya berlaku untuk Customer.');
    }

    // Lock the source payment before any account row: a cancel of it claims the same row first, so
    // the two serialize (a cancelled payment cannot also be refunded, nor its opening restored twice)
    // and keep the payment-then-accounts order of the cancel route.
    if (body.refundSourcePaymentId) {
      await tx.$queryRaw`SELECT id FROM payments WHERE id = ${body.refundSourcePaymentId} FOR UPDATE`;
    }

    const liabAssetAccount = isVendorRefund
      ? await systemAccounts.getAccount('AP')
      : await systemAccounts.getAccount('AR');

    const bankItem = {
      accountId: body.accountId,
      partyId: null as string | null,
      debit: isVendorRefund ? numAmount : 0,
      credit: isVendorRefund ? 0 : numAmount,
      description: `Refund ${isVendorRefund ? 'Vendor' : 'Pelanggan'}: ${paymentNumber}`,
    };
    const liabAssetItem = {
      accountId: liabAssetAccount.id,
      partyId: body.partyId,
      debit: isVendorRefund ? 0 : numAmount,
      credit: isVendorRefund ? numAmount : 0,
      description: `Refund ${isVendorRefund ? 'Vendor' : 'Pelanggan'}: ${paymentNumber} (restore ${isVendorRefund ? 'hutang' : 'piutang'})`,
    };

    const jvNumber = `JV-${paymentNumber}`;
    const existingJV = await tx.journalEntry.findUnique({ where: { entryNumber: jvNumber } });
    if (existingJV) throw new BusinessError(`Nomor jurnal ${jvNumber} sudah ada. Silakan coba lagi.`);

    const journalEntry = await tx.journalEntry.create({
      data: {
        entryNumber: jvNumber,
        date: parsedDate,
        narration: `Refund ${isVendorRefund ? 'Vendor' : 'Pelanggan'}: ${paymentNumber} - ${party.name}`,
        status: 'Submitted',
        fiscalYearId: fiscalYear.id,
        createdBy: userId,
        submittedAt: new Date(),
        items: { create: [bankItem, liabAssetItem] },
      },
    });

    await tx.accountingLedgerEntry.createMany({
      data: [bankItem, liabAssetItem].map((it) => ({
        date: parsedDate,
        accountId: it.accountId,
        partyId: it.partyId,
        debit: Number(it.debit),
        credit: Number(it.credit),
        referenceType: 'JournalEntry',
        referenceId: journalEntry.id,
        description: it.description,
        fiscalYearId: fiscalYear.id,
      })),
    });

    await updateAccountBalance(tx, bankItem.accountId, Number(bankItem.debit), Number(bankItem.credit));
    await updateAccountBalance(tx, liabAssetItem.accountId, Number(liabAssetItem.debit), Number(liabAssetItem.credit));

    // Link to the source payment: reopen its invoices (newest net amount first), then give back what
    // it took from the party's opening. The source rows are never changed (plan step 8 §2.6): the
    // refund writes negative rows of its own, dated the refund's date, so the active rows per target
    // add up to what is still settled. Throws if the refund exceeds what the source still has.
    if (body.refundSourcePaymentId) {
      const expectedType = isVendorRefund ? 'Pay' : 'Receive';
      // Read under the lock taken above: status and allocations as the last cancel or refund left them.
      const source = await tx.payment.findUnique({ where: { id: body.refundSourcePaymentId } });
      if (!source) throw new BusinessError('Pembayaran asal tidak ditemukan.');
      if (source.partyId !== body.partyId) throw new BusinessError('Pembayaran asal bukan dari pihak yang sama.');
      if (source.paymentType !== expectedType) {
        throw new BusinessError(`Pembayaran asal harus bertipe ${expectedType}.`);
      }
      if (source.status !== 'Submitted') throw new BusinessError('Pembayaran asal sudah dibatalkan.');
      // Its negative rows and journal may not settle before the source did, or the active rows of an
      // invoice as of a date in between would sum below zero.
      const refundDay = businessDayOf(parsedDate);
      const sourceDay = businessDayOf(source.date);
      if (refundDay < sourceDay) {
        throw new BusinessError(
          `Tanggal refund ${refundDay} sebelum tanggal pembayaran asal ${source.paymentNumber} (${sourceDay}). Refund tidak boleh bertanggal sebelum pembayaran yang dikembalikan.`,
          REFUND_BEFORE_SOURCE,
        );
      }

      const allocationDate = businessDateValue(parsedDate);
      const net = await netPaymentAllocationsInTx(tx, source.id);
      const byAmountDesc = (a: NetAllocation, b: NetAllocation) => b.amount.comparedTo(a.amount);
      let remaining = new Decimal(numAmount);
      const expectedInvoiceType = isVendorRefund ? 'PurchaseInvoice' : 'SalesInvoice';
      for (const alloc of net.filter((a) => a.invoiceType === expectedInvoiceType).sort(byAmountDesc)) {
        if (remaining.lte(0)) break;
        if (alloc.amount.lte(0)) continue;
        const reverseAmt = Decimal.min(remaining, alloc.amount);
        remaining = remaining.minus(reverseAmt);
        await tx.paymentAllocation.create({
          data: { paymentId: payment.id, invoiceType: alloc.invoiceType, invoiceId: alloc.invoiceId, allocatedAmount: reverseAmt.neg().toFixed(2), allocationDate },
        });

        if (isVendorRefund) {
          const inv = await tx.purchaseInvoice.findUnique({ where: { id: alloc.invoiceId } });
          if (inv) {
            const newOutstanding = new Decimal(inv.outstanding.toString()).plus(reverseAmt);
            const newStatus = newOutstanding.gte(new Decimal(inv.grandTotal.toString()))
              ? 'Submitted'
              : 'PartiallyPaid';
            await tx.purchaseInvoice.update({
              where: { id: inv.id },
              data: { outstanding: newOutstanding.toNumber(), status: newStatus },
            });
          }
        } else {
          await setSalesInvoiceOutstandingInTx(tx, alloc.invoiceId, { delta: reverseAmt });
        }
      }

      // Then what the source payment took from the party's opening, back into the same bucket.
      for (const alloc of net.filter((a) => isOpeningAllocation(a.invoiceType)).sort(byAmountDesc)) {
        if (remaining.lte(0)) break;
        if (alloc.amount.lte(0)) continue;
        const reverseAmt = Decimal.min(remaining, alloc.amount);
        remaining = remaining.minus(reverseAmt);
        await tx.paymentAllocation.create({
          data: { paymentId: payment.id, invoiceType: alloc.invoiceType, invoiceId: alloc.invoiceId, allocatedAmount: reverseAmt.neg().toFixed(2), allocationDate },
        });
        await restorePartyOpening(tx, body.partyId, alloc.invoiceType, reverseAmt.toFixed(2));
      }

      if (remaining.gt(new Decimal('0.01'))) {
        throw new BusinessError(
          `Nilai refund (${numAmount}) melebihi total alokasi pembayaran asal yang tersedia.`,
        );
      }
    }

    // The source link is written once the source passed the checks above (a missing id would
    // otherwise surface as a foreign key error instead of the message).
    await tx.payment.update({
      where: { id: payment.id },
      data: { journalEntryId: journalEntry.id, sourcePaymentId: body.refundSourcePaymentId ?? null },
    });
    await assertPartySideLocked(tx, body.partyId, isVendorRefund ? 'PAYABLE' : 'RECEIVABLE');
    await recalcPartyOutstanding(tx, body.partyId);
    return { payment, party, unallocatedAmount: 0 };
  }

  // Receive / Pay
  const arAccount = await systemAccounts.getAccount('AR');
  const apAccount = await systemAccounts.getAccount('AP');

  // Multi-account splits (e.g. invoice 280jt → BCA 270jt + Petty 7.5jt +
  // Beban Komisi 2.5jt) vs single account fallback.
  const useSplits = Array.isArray(body.splits) && body.splits.length > 0;
  const splits = useSplits
    ? body.splits!
    : [{ accountId: body.accountId, amount: numAmount, notes: null as string | null }];

  const splitsSum = splits.reduce((s, sp) => s.plus(new Decimal(sp.amount)), new Decimal(0));
  if (splitsSum.minus(new Decimal(numAmount)).abs().gt(new Decimal('0.01'))) {
    throw new BusinessError(
      `Total split (${splitsSum.toFixed(2)}) tidak sama dengan jumlah pembayaran (${numAmount.toFixed(2)}).`,
    );
  }

  await assertSplitAccounts(tx, body.paymentType, splits.map((sp) => sp.accountId), body.accountId);

  if (useSplits) {
    await tx.paymentSplit.createMany({
      data: splits.map((sp) => ({
        paymentId: payment.id,
        accountId: sp.accountId,
        amount: sp.amount,
        notes: sp.notes ?? null,
      })),
    });
  }

  const jvNumber = `JV-${paymentNumber}`;
  const existingJV = await tx.journalEntry.findUnique({ where: { entryNumber: jvNumber } });
  if (existingJV) throw new BusinessError(`Nomor jurnal ${jvNumber} sudah ada. Silakan coba lagi.`);

  const splitItems = splits.map((sp) => ({
    accountId: sp.accountId,
    partyId: body.paymentType === 'Pay' ? body.partyId : null,
    debit: body.paymentType === 'Receive' ? sp.amount : 0,
    credit: body.paymentType === 'Receive' ? 0 : sp.amount,
    description: `Pembayaran: ${paymentNumber}${sp.notes ? ` (${sp.notes})` : ''}`,
  }));
  const arApItem = body.paymentType === 'Receive'
    ? {
        accountId: arAccount.id,
        partyId: body.partyId,
        debit: 0,
        credit: numAmount,
        description: `Pembayaran: ${paymentNumber}`,
      }
    : {
        accountId: apAccount.id,
        partyId: body.partyId,
        debit: numAmount,
        credit: 0,
        description: `Pembayaran: ${paymentNumber}`,
      };

  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber: jvNumber,
      date: parsedDate,
      narration: `Pembayaran ${body.paymentType}: ${paymentNumber} - ${party.name}`,
      status: 'Submitted',
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: { create: [...splitItems, arApItem] },
    },
  });

  await tx.accountingLedgerEntry.createMany({
    data: [
      ...splitItems.map((it) => ({
        date: parsedDate,
        accountId: it.accountId,
        partyId: it.partyId,
        debit: Number(it.debit),
        credit: Number(it.credit),
        referenceType: 'JournalEntry',
        referenceId: journalEntry.id,
        description: it.description,
        fiscalYearId: fiscalYear.id,
      })),
      {
        date: parsedDate,
        accountId: arApItem.accountId,
        partyId: arApItem.partyId,
        debit: Number(arApItem.debit),
        credit: Number(arApItem.credit),
        referenceType: 'JournalEntry',
        referenceId: journalEntry.id,
        description: arApItem.description,
        fiscalYearId: fiscalYear.id,
      },
    ],
  });

  for (const it of splitItems) {
    await updateAccountBalance(tx, it.accountId, Number(it.debit), Number(it.credit));
  }
  await updateAccountBalance(tx, arApItem.accountId, Number(arApItem.debit), Number(arApItem.credit));

  await tx.payment.update({ where: { id: payment.id }, data: { journalEntryId: journalEntry.id } });

  const unallocatedAmount = await autoAllocatePayment(
    tx,
    payment.id,
    body.partyId,
    body.paymentType,
    numAmount,
    businessDateValue(parsedDate),
  );

  // The unallocated remainder takes the party's opening on the payment's side (receivable for a
  // Receive, payable for a Pay), recorded as Opening* allocations so a cancel or a refund puts it
  // back (plan step 5 PR-5.13).
  if (unallocatedAmount > 0.01) {
    const side = paymentOpeningSide(body.paymentType === 'Receive' ? 'Receive' : 'Pay');
    const taken = await consumePartyOpening(tx, payment.id, body.partyId, side, unallocatedAmount.toFixed(2), businessDateValue(parsedDate));
    const finalUnallocated = new Decimal(unallocatedAmount).minus(taken.toString());
    if (finalUnallocated.gt(new Decimal('0.01'))) {
      logger.warn({ paymentId: payment.id, unallocatedAmount: finalUnallocated.toNumber() }, 'Overpayment: sisa pembayaran tidak teralokasi');
    }
  }

  // Receive posts to the receivable side, Pay to the payable side; re-read under the party row lock.
  await assertPartySideLocked(tx, body.partyId, body.paymentType === 'Receive' ? 'RECEIVABLE' : 'PAYABLE');
  await recalcPartyOutstanding(tx, body.partyId);
  return { payment, party, unallocatedAmount };
}

type SubmittedPayment = Awaited<ReturnType<typeof submitPaymentInTx>>;

/** Tag Proforma hanya untuk CustomerDeposit; proforma harus aktif dan milik customer yang sama. */
async function proformaTagOf(tx: Tx, body: SubmitPaymentInput): Promise<string | null> {
  if (body.paymentType !== 'CustomerDeposit' || !body.proformaInvoiceId) return null;
  const pf = await tx.proformaInvoice.findUnique({ where: { id: body.proformaInvoiceId } });
  if (!pf) throw new BusinessError('Proforma Invoice tidak ditemukan.');
  if (pf.status === 'Cancelled') throw new BusinessError('Proforma Invoice sudah dibatalkan.');
  if (pf.partyId !== body.partyId) throw new BusinessError('Customer pada uang muka tidak sama dengan Proforma Invoice.');
  return pf.id;
}

/**
 * An opening deposit from the deposit screen (or AIRA): the opening balance service posts it on the
 * cut-over date as the party's VDEP/CDEP opening, replacing the earlier one. `body.date` must be the
 * cut-over day; `body.accountId` is ignored (the counter account is the opening equity). The
 * reference, notes and (customer) Sales Order / Proforma tags go on the new deposit payment.
 */
async function submitOpeningDepositInTx(tx: Tx, body: SubmitPaymentInput, parsedDate: Date, userId: string): Promise<SubmittedPayment> {
  const party = await tx.party.findUnique({ where: { id: body.partyId } });
  if (!party) throw new BusinessError('Data mitra tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Mitra sudah tidak aktif.');
  const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : businessDayOf(parsedDate);
  const isCustomer = body.paymentType === 'CustomerDeposit';
  const outcome = await setOpeningBalanceInTx(tx, {
    target: { kind: 'PARTY', partyId: body.partyId, subledger: isCustomer ? 'CDEP' : 'VDEP' },
    amount: String(body.amount),
    asOfDate,
    userId,
    deposit: {
      referenceNo: body.referenceNo || null,
      notes: body.notes || null,
      salesOrderId: isCustomer ? (body.salesOrderId ?? null) : null,
      proformaInvoiceId: await proformaTagOf(tx, body),
    },
  });
  if (!outcome.payment) throw new BusinessError('Saldo awal uang muka tidak tercatat.');
  return { payment: outcome.payment, party, unallocatedAmount: 0 };
}

/** The Supplier's open purchase invoices, FOR UPDATE in id order (what a Pay may allocate to). */
async function lockOpenPurchaseInvoices(tx: Tx, partyId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE party_id = ${partyId} AND status IN ('Submitted', 'PartiallyPaid', 'Overdue') ORDER BY id FOR UPDATE`;
}

/**
 * Auto-allocate a Receive/Pay payment to outstanding invoices (oldest-first).
 * Locks invoice rows with FOR UPDATE to prevent concurrent allocation drift.
 * Returns the unallocated remainder.
 */
async function autoAllocatePayment(
  tx: Tx,
  paymentId: string,
  partyId: string,
  paymentType: string,
  amount: number,
  allocationDate: Date,
): Promise<number> {
  let remaining = new Decimal(amount);

  if (paymentType === 'Receive') {
    await tx.$queryRaw`SELECT id FROM sales_invoices WHERE party_id = ${partyId} AND status IN ('Submitted', 'PartiallyPaid', 'Overdue') FOR UPDATE`;
    // Nothing left to pay (e.g. a legacy Submitted invoice emptied by a full return) gets no
    // allocation: a Rp 0 allocation would only flip its status.
    const invoices = await tx.salesInvoice.findMany({
      where: { partyId, status: { in: ['Submitted', 'PartiallyPaid', 'Overdue'] }, outstanding: { gt: OUTSTANDING_TOLERANCE.toNumber() } },
      orderBy: { date: 'asc' },
    });

    for (const inv of invoices) {
      if (remaining.lte(0)) break;
      const outstanding = new Decimal(inv.outstanding.toString());
      if (outstanding.lte(OUTSTANDING_TOLERANCE)) continue;
      const allocate = Decimal.min(remaining, outstanding);
      remaining = remaining.minus(allocate);

      await setSalesInvoiceOutstandingInTx(tx, inv.id, { delta: allocate.neg() });
      await tx.paymentAllocation.create({
        data: {
          paymentId,
          invoiceType: 'SalesInvoice',
          invoiceId: inv.id,
          allocatedAmount: allocate.toNumber(),
          allocationDate,
        },
      });
    }
  } else {
    await lockOpenPurchaseInvoices(tx, partyId); // already held since the start of the Pay
    const invoices = await tx.purchaseInvoice.findMany({
      where: { partyId, status: { in: ['Submitted', 'PartiallyPaid', 'Overdue'] } },
      orderBy: { date: 'asc' },
    });

    for (const inv of invoices) {
      if (remaining.lte(0)) break;
      const outstanding = new Decimal(inv.outstanding.toString());
      const allocate = Decimal.min(remaining, outstanding);
      remaining = remaining.minus(allocate);
      const newOutstanding = outstanding.minus(allocate);
      const newStatus = newOutstanding.lte(new Decimal('0.01')) ? 'Paid' : 'PartiallyPaid';

      await tx.purchaseInvoice.update({
        where: { id: inv.id },
        data: { outstanding: newOutstanding.toNumber(), status: newStatus },
      });
      await tx.paymentAllocation.create({
        data: {
          paymentId,
          invoiceType: 'PurchaseInvoice',
          invoiceId: inv.id,
          allocatedAmount: allocate.toNumber(),
          allocationDate,
        },
      });
    }
  }

  return remaining.gt(0) ? remaining.toNumber() : 0;
}

/** One allocation target of a payment, netted (plan step 8 §2.6/§2.7). */
export interface NetAllocation {
  invoiceType: string;
  invoiceId: string;
  /** Active rows of the payment plus the negative rows of its active refunds. */
  amount: Decimal;
  /** The active rows behind `amount`, the payment's own and its refunds'. */
  rowIds: string[];
}

/**
 * The active allocations of a Receive/Pay per target (invoice or opening bucket), less what its
 * active refunds took back with their negative rows. A refund from before PR-8.P2 cut the source rows
 * in place and has no rows; both shapes net the same. Order: first row date, then id.
 * Moves to services/paymentAllocation.ts with PR-8.P3a/8.P3b.
 */
export async function netPaymentAllocationsInTx(tx: Tx, paymentId: string): Promise<NetAllocation[]> {
  const rows = await tx.paymentAllocation.findMany({
    where: {
      isCancelled: false,
      OR: [
        { paymentId },
        { payment: { sourcePaymentId: paymentId, paymentType: { in: ['VendorRefund', 'CustomerRefund'] }, status: { not: 'Cancelled' } } },
      ],
    },
    orderBy: [{ allocationDate: 'asc' }, { id: 'asc' }],
  });
  const byTarget = new Map<string, NetAllocation>();
  for (const row of rows) {
    const key = `${row.invoiceType}:${row.invoiceId}`;
    const prev = byTarget.get(key);
    const amount = new Decimal(row.allocatedAmount.toString());
    byTarget.set(key, prev
      ? { ...prev, amount: prev.amount.plus(amount), rowIds: [...prev.rowIds, row.id] }
      : { invoiceType: row.invoiceType, invoiceId: row.invoiceId, amount, rowIds: [row.id] });
  }
  return [...byTarget.values()];
}
