import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { applyAccountImpacts, recalcPartyOutstanding } from '../utils/accountBalance';
import { assertPartySideLocked } from './ledger/partySides';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { mappedAccount, systemAccounts } from './systemAccounts';
import { createDepositCreditInTx, type DepositCredit } from './depositCredit';
import { lockArThenSalesInvoiceInTx } from './salesInvoiceStatus';
import { businessDateValue, businessDayOf } from '../utils/businessDate';
import { setOpeningBalanceInTx } from './ledger/openingBalance';
import {
  PAYMENT_ALLOCATION_NOT_ALLOWED, allocationSideOfPayment, applyPaymentAllocationInTx,
  planOverpaymentDepositInTx, planPaymentAllocationInTx, type AllocationSide, type ExplicitAllocationInput,
  type OverpaymentMode, type PaymentAllocationPlan,
} from './paymentAllocation';
import { applyRefundToSourceInTx, lockRefundSourceInTx, refundSideOfPayment, requireRefundSource } from './paymentRefund';
import {
  assertPostableAccounts,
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
  /**
   * Receive / Pay: the invoices to settle. Undefined = FIFO; sent (even empty) = exactly these, no
   * FIFO (plan step 8 §2.3). Refused on the other payment types.
   */
  allocations?: readonly ExplicitAllocationInput[];
  /**
   * Receive / Pay: a remainder no invoice or opening takes. Empty or 'reject' refuses it
   * (PAYMENT_OVERPAYMENT); 'deposit' makes it a deposit of the party (plan step 8 §2.4).
   */
  overpayment?: OverpaymentMode;
}

/** Whether the payment records an opening balance and moves no money; on the other types the flag does nothing. */
/**
 * What the journal of a payment is called. The words of a deposit stay "Uang Muka Vendor/Pelanggan": they are how
 * depositCancelGuard finds the journal of a deposit without a link.
 */
export const JOURNAL_WORDS = {
  Receive: 'Penerimaan dari Customer', Pay: 'Pembayaran ke Supplier', VendorRefund: 'Refund dari Supplier', CustomerRefund: 'Refund ke Customer',
} as const;

export const isOpeningDeposit = (body: Pick<SubmitPaymentInput, 'isOpeningBalance' | 'paymentType'>): boolean =>
  body.isOpeningBalance === true && (body.paymentType === 'VendorDeposit' || body.paymentType === 'CustomerDeposit');

export { REFUND_BEFORE_SOURCE } from './paymentRefund';

/** Error code: the payment account (body.accountId) is not mapped to CASH. */
export const PAYMENT_ACCOUNT_NOT_CASH = 'PAYMENT_ACCOUNT_NOT_CASH';
/** Error code: no split of a Receive/Pay is a cash or bank account. */
export const PAYMENT_SPLIT_NO_CASH = 'PAYMENT_SPLIT_NO_CASH';
/** Error code: a Receive/Pay with splits names a payment account that is not one of its cash splits. */
export const PAYMENT_ACCOUNT_NOT_SPLIT = 'PAYMENT_ACCOUNT_NOT_SPLIT';

/**
 * The given accounts mapped to CASH now, matched by account id (systemAccounts.getCashAccountIds,
 * never by number prefix: 1.1.10 is not a cash account just because 1.1.1 is, plan step 8 §2.9).
 * Read through the caller's transaction.
 */
async function cashAccountIdsOf(tx: Tx, accountIds: readonly string[]): Promise<Set<string>> {
  const cash = new Set(await systemAccounts.getCashAccountIds(tx));
  return new Set(accountIds.filter((id) => cash.has(id)));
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

/**
 * Submit a payment. Journal by paymentType:
 *   - VendorDeposit:   DR Uang Muka Vendor / CR Kas
 *   - CustomerDeposit: DR Kas / CR Uang Muka Pelanggan
 *   - an opening deposit (isOpeningBalance) goes to the opening balance service instead: dated on
 *     the cut-over date (another date is OPENING_DATE_MISMATCH), keyed per party, and it replaces
 *     the party's earlier opening deposit of that kind instead of adding to it
 *   - VendorRefund:    DR Bank / CR Hutang Usaha — supplier returns money of a source Pay
 *                      (required, source_payment_id): its unallocated rest first, then
 *                      negative allocation rows of the refund reopen its invoices, then give
 *                      back what it took from the opening; the source rows stay as they are
 *                      (services/paymentRefund.ts)
 *   - CustomerRefund:  DR Piutang Usaha / CR Bank — we return money of a source Receive
 *                      the same way as VendorRefund
 *   - Receive:         DR Kas (multi-split) / CR Piutang Usaha — allocated to the chosen
 *                      sales invoices, or FIFO to the oldest open ones dated on or before it
 *                      [/ CR Uang Muka Customer (partyId) for an overpaid rest made a deposit]
 *   - Pay:             DR Hutang Usaha [+ DR Uang Muka Supplier (partyId)] / CR Kas (multi-split)
 *                      — the same over purchase invoices
 * Allocation is services/paymentAllocation.ts. The remainder no invoice took takes the party's opening
 * on the payment's side (an Opening* allocation, services/ledger/partyOpeningConsumption.ts); more
 * than 0.01 left after that is refused (PAYMENT_OVERPAYMENT, decision #12) unless `overpayment` is
 * 'deposit': then that rest is posted on the deposit line of the same journal and held as a deposit
 * credit (services/depositCredit.ts, source_payment_id = this payment) with a second PAY number.
 */
export async function submitPaymentInTx(
  tx: Tx,
  body: SubmitPaymentInput,
  userId: string,
): Promise<{
  payment: Awaited<ReturnType<Tx['payment']['create']>>;
  party: Awaited<ReturnType<Tx['party']['findUnique']>>;
  /** Receive/Pay: the part that went to the party's opening (Opening* rows). */
  openingTakenAmount: number;
  /** Receive/Pay: what no Invoice and no opening took; at most 0.01, as more is refused. */
  unallocatedAmount: number;
  /** Receive/Pay with `overpayment: 'deposit'`: the deposit credit the overpaid rest became. */
  depositCredit: DepositCredit | null;
}> {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');

  if (isOpeningDeposit(body)) return submitOpeningDepositInTx(tx, body, parsedDate, userId);

  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);
  const bankAccount = await tx.account.findUnique({ where: { id: body.accountId } });
  if (!bankAccount) throw new BusinessError('Akun kas/bank tidak ditemukan.');
  await assertPaymentAccount(tx, body.accountId);

  const party = await tx.party.findUnique({ where: { id: body.partyId } });
  if (!party) throw new BusinessError('Data mitra tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Mitra sudah tidak aktif.');

  const proformaInvoiceId = await proformaTagOf(tx, body);

  const allocationSide = allocationSideOfPayment(body.paymentType);
  if (!allocationSide && body.allocations && body.allocations.length > 0) {
    throw new BusinessError(
      'Alokasi Invoice hanya berlaku untuk penerimaan (Receive) dan pembayaran (Pay).',
      PAYMENT_ALLOCATION_NOT_ALLOWED,
    );
  }
  const allocationPlan = allocationSide
    ? await lockAndPlanAllocation(tx, body, allocationSide, parsedDate)
    : null;
  const refundSide = refundSideOfPayment(body.paymentType);
  const refundSourceId = refundSide ? requireRefundSource(body.refundSourcePaymentId) : null;
  if (refundSide && refundSourceId) await lockRefundSourceInTx(tx, refundSide, refundSourceId);
  const depositAmount = allocationSide && allocationPlan
    ? await planOverpaymentDepositInTx(tx, { side: allocationSide, partyId: body.partyId, plan: allocationPlan, overpayment: body.overpayment })
    : new Decimal(0);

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
  // The deposit credit's PAY number joins the payment's (lock order step 3), before any account row;
  // taken once the payment row holds the first number, as the series continues after its maximum.
  const creditNumber = depositAmount.gt(0) ? await generateDocumentNumber(tx, 'PAY', parsedDate, fiscalYear.id) : null;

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

    await applyAccountImpacts(tx, [
      { accountId: depositAccount.id, debit: numAmount, credit: 0 },
      { accountId: creditAccountId, debit: 0, credit: numAmount },
    ]);

    await assertPartySideLocked(tx, body.partyId, 'PAYABLE');
    await tx.party.update({
      where: { id: body.partyId },
      data: { depositBalance: { increment: numAmount } },
    });

    await tx.payment.update({ where: { id: payment.id }, data: { journalEntryId: journalEntry.id } });
    return { payment, party, openingTakenAmount: 0, unallocatedAmount: 0, depositCredit: null };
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

    await applyAccountImpacts(tx, [
      { accountId: debitAccountId, debit: numAmount, credit: 0 },
      { accountId: depositAccount.id, debit: 0, credit: numAmount },
    ]);

    await assertPartySideLocked(tx, body.partyId, 'RECEIVABLE');
    await tx.party.update({
      where: { id: body.partyId },
      data: { customerDepositBalance: { increment: numAmount } },
    });

    await tx.payment.update({ where: { id: payment.id }, data: { journalEntryId: journalEntry.id } });
    return { payment, party, openingTakenAmount: 0, unallocatedAmount: 0, depositCredit: null };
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
      description: `${JOURNAL_WORDS[isVendorRefund ? 'VendorRefund' : 'CustomerRefund']}: ${paymentNumber} (${isVendorRefund ? 'hutang' : 'piutang'} kembali)`,
    };

    const jvNumber = `JV-${paymentNumber}`;
    const existingJV = await tx.journalEntry.findUnique({ where: { entryNumber: jvNumber } });
    if (existingJV) throw new BusinessError(`Nomor jurnal ${jvNumber} sudah ada. Silakan coba lagi.`);

    const journalEntry = await tx.journalEntry.create({
      data: {
        entryNumber: jvNumber,
        date: parsedDate,
        narration: `${JOURNAL_WORDS[isVendorRefund ? 'VendorRefund' : 'CustomerRefund']}: ${paymentNumber} - ${party.name}`,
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

    await applyAccountImpacts(tx, [bankItem, liabAssetItem]);

    // Give back what the source still holds: its unallocated rest, its invoices, its opening; the
    // source rows are never changed (plan step 8 §2.6). Throws if the refund exceeds that.
    if (refundSide && refundSourceId) {
      await applyRefundToSourceInTx(tx, {
        side: refundSide, sourcePaymentId: refundSourceId, partyId: body.partyId, date: parsedDate,
        refundPaymentId: payment.id, amount: numAmount,
      });
    }

    // The source link is written once the source passed the checks above (a missing id would
    // otherwise surface as a foreign key error instead of the message).
    await tx.payment.update({
      where: { id: payment.id },
      data: { journalEntryId: journalEntry.id, sourcePaymentId: refundSourceId },
    });
    await assertPartySideLocked(tx, body.partyId, isVendorRefund ? 'PAYABLE' : 'RECEIVABLE');
    await recalcPartyOutstanding(tx, body.partyId);
    return { payment, party, openingTakenAmount: 0, unallocatedAmount: 0, depositCredit: null };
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
  // AR / AP takes what the invoices and the opening settle; an overpaid rest made a deposit goes on
  // the side's deposit account with the party (plan step 8 §2.4), in the same journal.
  const settledAmount = new Decimal(numAmount).minus(depositAmount).toNumber();
  const arApItem = body.paymentType === 'Receive'
    ? {
        accountId: arAccount.id,
        partyId: body.partyId,
        debit: 0,
        credit: settledAmount,
        description: `Pembayaran: ${paymentNumber}`,
      }
    : {
        accountId: apAccount.id,
        partyId: body.partyId,
        debit: settledAmount,
        credit: 0,
        description: `Pembayaran: ${paymentNumber}`,
      };
  const depositItem = creditNumber
    ? {
        accountId: (await mappedAccount(tx, body.paymentType === 'Receive' ? 'CUSTOMER_DEPOSIT' : 'VENDOR_DEPOSIT')).id,
        partyId: body.partyId,
        debit: body.paymentType === 'Receive' ? 0 : depositAmount.toNumber(),
        credit: body.paymentType === 'Receive' ? depositAmount.toNumber() : 0,
        description: `Kelebihan bayar ${paymentNumber} menjadi uang muka ${creditNumber}`,
      }
    : null;
  // A payment made a deposit whole (no invoice, no opening) has no AR / AP line.
  const partyItems = depositItem ? [...(settledAmount > 0 ? [arApItem] : []), depositItem] : [arApItem];

  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber: jvNumber,
      date: parsedDate,
      narration: `${JOURNAL_WORDS[body.paymentType === 'Receive' ? 'Receive' : 'Pay']}: ${paymentNumber} - ${party.name}`,
      status: 'Submitted',
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: { create: [...splitItems, ...partyItems] },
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
      ...partyItems.map((it) => ({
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
    ],
  });

  // Account rows in id order (plan step 8 §2.2 step 4), AR already held for a Receive: the deposit
  // line puts the deposit account in this journal, and the deposit submit, refund and cancel writers
  // post that account and cash in id order too, so a line-order update could deadlock against them.
  await applyAccountImpacts(tx, [...splitItems, ...partyItems]);

  await tx.payment.update({ where: { id: payment.id }, data: { journalEntryId: journalEntry.id } });

  // The remainder (less a deposit) takes the party's opening on the payment's side (receivable for a
  // Receive, payable for a Pay), recorded as Opening* allocations so a cancel or a refund puts it back
  // (plan step 5 PR-5.13). Anything left after that is refused: the journal credits AR / debits AP for
  // all but the deposit, and an unallocated rest would leave the GL apart from the subledger (§2.4).
  // Receive posts to the receivable side, Pay to the payable side; checked under the party row lock
  // (after the account rows, as the opening below takes it) before a remainder is judged, so a Pay to
  // a Customer is refused for its side, not as an overpayment.
  await assertPartySideLocked(tx, body.partyId, body.paymentType === 'Receive' ? 'RECEIVABLE' : 'PAYABLE');
  let openingTakenAmount = 0;
  let unallocatedAmount = 0;
  if (allocationSide && allocationPlan) {
    const applied = await applyPaymentAllocationInTx(tx, payment.id, {
      side: allocationSide, partyId: body.partyId, plan: allocationPlan, allocationDate: businessDateValue(parsedDate),
      deposit: depositAmount,
    });
    openingTakenAmount = applied.openingTaken.toNumber();
    unallocatedAmount = applied.unallocated.gt(0) ? applied.unallocated.toNumber() : 0;
  }

  // The deposit credit of the overpaid rest: a deposit Payment without a journal of its own (the
  // deposit line above posts it), owned by this payment through source_payment_id. Cancelling this
  // payment releases it (services/paymentCancel.ts); the deposit menus refuse to cancel it.
  const depositCredit = creditNumber
    ? await createDepositCreditInTx(tx, {
        side: body.paymentType === 'Receive' ? 'CUSTOMER' : 'VENDOR',
        source: { kind: 'Payment', sourcePaymentId: payment.id },
        partyId: body.partyId,
        amount: depositAmount.toFixed(2),
        date: parsedDate,
        fiscalYearId: fiscalYear.id,
        referenceNo: paymentNumber,
        notes: `Kelebihan bayar ${paymentNumber}`,
        userId,
        paymentNumber: creditNumber,
      })
    : null;

  await recalcPartyOutstanding(tx, body.partyId);
  return { payment, party, openingTakenAmount, unallocatedAmount, depositCredit };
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
  return { payment: outcome.payment, party, openingTakenAmount: 0, unallocatedAmount: 0, depositCredit: null };
}

/**
 * Locks the invoices a Receive / Pay may settle, then plans its allocation, before the PAY number and
 * any account row (plan step 8 §2.2, services/inventory/stockLocks.ts):
 * - Receive: the AR account row, then the chosen sales invoices (or, without a choice, every open
 *   invoice of the Customer) in id order. A return, invoice cancel or deposit-apply cancel holds AR
 *   and then its invoice; a Receive that took the invoices before AR could deadlock against it.
 * - Pay: the Supplier's open purchase invoices in id order (step 1a), before its PAY number and the AP
 *   row. A purchase return, invoice cancel or price revision holds its invoice and then takes a PAY
 *   number or posts to AP.
 */
async function lockAndPlanAllocation(tx: Tx, body: SubmitPaymentInput, side: AllocationSide, paymentDate: Date): Promise<PaymentAllocationPlan> {
  if (side === 'RECEIVABLE') {
    await lockArThenSalesInvoiceInTx(tx, body.allocations ? body.allocations.map((a) => a.invoiceId) : { openOfPartyId: body.partyId });
  } else {
    await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE party_id = ${body.partyId} AND status IN ('Submitted', 'PartiallyPaid', 'Overdue') ORDER BY id FOR UPDATE`;
  }
  return planPaymentAllocationInTx(tx, {
    side, partyId: body.partyId, paymentDate, amount: body.amount, explicit: body.allocations,
  });
}
