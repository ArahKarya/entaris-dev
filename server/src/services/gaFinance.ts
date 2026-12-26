import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { updateBalancesForItems, recalcPartyOutstanding } from '../utils/accountBalance';
import { assertPartySideLocked } from './ledger/partySides';
import { assertDateOrder } from '../utils/dateOrder';
import { BusinessError } from '../utils/errors';
import { isCalendarDate } from '../utils/calendarDay';
import { mappedAccount } from './systemAccounts';
import { lockAccounts } from './coa/accountStructure';
import { PAYMENT_ACCOUNT_RULE, PURCHASE_LINE_RULE, assertPostableAccount, type PostableRule } from './ledger/accountGuard';
import { voidJournalInTx } from '../utils/journalCancel';
import type { CancelTrail } from '../utils/cancelClaim';
import { assertTaxNotPaidManually, billAmountOf, isBillLinked } from './gaBillGuard';
import { lockServiceLog } from './gaVehicleServiceJournal';
import { cancelPurchaseInvoiceInTx } from './invoiceCancellation';

/**
 * GA/EAM bill posting (vehicle tax, EAM service logs, spare-part MRs). Two paths:
 *   Journal (paid now):          DR expense / CR cash-bank
 *   Purchase invoice (billed):   DR expense / CR the mapped AP account, settled via Payments
 * The writers check their accounts (services/ledger/accountGuard.ts): the expense under
 * BILL_EXPENSE_RULE, the cash-bank account under PAYMENT_ACCOUNT_RULE (mapped to CASH, by id).
 * Each GA document has at most one journal (unique journal_entry_id); cancel before re-posting.
 */

type Tx = Prisma.TransactionClient;

export const ACC_VEHICLE_TAX = '6.41'; // Vehicle tax & licensing expense. 6.17 is income tax expense, not vehicle tax; entries before Aug 2026 sit in 6.7.
export const ACC_VEHICLE_MAINTENANCE = '6.7'; // Beban Pemeliharaan Kendaraan

export type GaBillKind = 'VEHICLE_TAX' | 'SERVICE_LOG' | 'MATERIAL_REQUEST';
export type GaPayMethod = 'JOURNAL' | 'PURCHASE_INVOICE';

export interface PayGaBillArgs {
  kind: GaBillKind;
  id: string;
  method: GaPayMethod;
  /** Akun beban (debit). Kalau kosong dipakai default per jenis tagihan. */
  accountId?: string | null;
  /** Akun kas/bank (kredit) — hanya untuk method JOURNAL. */
  creditAccountId?: string | null;
  /** Vendor — wajib untuk method PURCHASE_INVOICE. */
  partyId?: string | null;
  /** Override nominal (default ambil dari dokumen GA). */
  amount?: number | null;
  /** The amount differs from the bill on purpose: it is what the bill finally cost (billAmountOf). */
  confirmFinalAmount?: boolean;
  /** Payment date, required (billDayOf): a missing one was once posted on the document's own date. */
  date?: string | null;
  dueDate?: string | null;
  notes?: string | null;
  userId: string;
}

function billDayOf(value: string | null | undefined, refusal: string): Date {
  if (!isCalendarDate(value)) throw new BusinessError(refusal);
  return new Date(value);
}

const paymentDateOf = (args: PayGaBillArgs): Date =>
  billDayOf(args.date, 'Tanggal pembayaran tagihan wajib diisi dengan tanggal yang benar (YYYY-MM-DD).');

const billDueDateOf = (args: PayGaBillArgs): Date | null =>
  args.dueDate ? billDayOf(args.dueDate, 'Jatuh tempo tagihan bukan tanggal yang benar (YYYY-MM-DD).') : null;

async function accountByNumber(tx: Tx, accountNumber: string) {
  const acc = await tx.account.findFirst({
    where: { accountNumber, isGroup: false },
    select: { id: true, accountNumber: true, name: true },
  });
  if (!acc) {
    throw new BusinessError(`Akun ${accountNumber} tidak ditemukan di COA. Pilih akun secara manual.`);
  }
  return acc;
}

/**
 * The expense side of a bill, on both paths: what a line of a purchase invoice without an item may take
 * (active detail expense account or prepaid expense; never a control, tax or register account).
 */
const BILL_EXPENSE_RULE: PostableRule = { ...PURCHASE_LINE_RULE, label: 'Akun beban' };

const expenseAccountIdOf = async (tx: Tx, accountId: string | null | undefined, defaultNumber: string): Promise<string> =>
  accountId || (await accountByNumber(tx, defaultNumber)).id;

const cashAccountIdOf = async (tx: Tx, accountId?: string | null): Promise<string> =>
  accountId || (await mappedAccount(tx, 'CASH')).id;

/** Bikin JE 2 baris + ledger + update saldo. Dipakai jalur JOURNAL. */
async function createSimpleJournal(
  tx: Tx,
  opts: {
    date: Date;
    narration: string;
    debitAccountId: string;
    creditAccountId: string;
    amount: number;
    partyId?: string | null;
    userId: string;
  },
) {
  if (opts.debitAccountId === opts.creditAccountId) {
    throw new BusinessError('Akun beban dan akun sumber dana tidak boleh sama.');
  }
  const fiscalYear = await getOpenFiscalYear(tx, opts.date);
  const entryNumber = await generateDocumentNumber(tx, 'JV', opts.date, fiscalYear.id);
  // Locked after the number and before the first write, as postJournal does.
  await lockAccounts(tx, [opts.debitAccountId, opts.creditAccountId]);
  await assertPostableAccount(tx, opts.debitAccountId, BILL_EXPENSE_RULE);
  await assertPostableAccount(tx, opts.creditAccountId, PAYMENT_ACCOUNT_RULE);

  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber,
      date: opts.date,
      narration: opts.narration,
      status: 'Submitted',
      fiscalYearId: fiscalYear.id,
      createdBy: opts.userId,
      submittedAt: new Date(),
      items: {
        create: [
          { accountId: opts.debitAccountId, debit: opts.amount, credit: 0, description: opts.narration },
          {
            accountId: opts.creditAccountId,
            partyId: opts.partyId ?? null,
            debit: 0,
            credit: opts.amount,
            description: opts.narration,
          },
        ],
      },
    },
    include: { items: true },
  });

  await tx.accountingLedgerEntry.createMany({
    data: journalEntry.items.map((item) => ({
      date: opts.date,
      accountId: item.accountId,
      partyId: item.partyId ?? null,
      debit: item.debit,
      credit: item.credit,
      referenceType: 'JournalEntry',
      referenceId: journalEntry.id,
      description: opts.narration,
      fiscalYearId: fiscalYear.id,
    })),
  });

  await updateBalancesForItems(
    tx,
    journalEntry.items.map((i) => ({
      accountId: i.accountId,
      debit: Number(i.debit),
      credit: Number(i.credit),
    })),
  );

  if (opts.partyId) await recalcPartyOutstanding(tx, opts.partyId);

  return journalEntry;
}

/**
 * Non-inventory expense purchase invoice + JE. Deliberately not submitPurchaseInvoiceInTx,
 * which forces DR Persediaan; GA bills are direct expenses, not warehouse stock.
 */
async function createExpensePurchaseInvoice(
  tx: Tx,
  opts: {
    date: Date;
    dueDate?: Date | null;
    partyId: string;
    expenseAccountId: string;
    amount: number;
    itemName: string;
    /** 'service' for tax / vehicle service bills, 'product' for spare parts. */
    itemType: 'product' | 'service';
    narration: string;
    notes?: string | null;
    userId: string;
  },
) {
  assertDateOrder('invoiceDue', opts.date, opts.dueDate);
  const party = await tx.party.findUnique({ where: { id: opts.partyId } });
  if (!party) throw new BusinessError('Data supplier tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Supplier sudah tidak aktif.');

  const fiscalYear = await getOpenFiscalYear(tx, opts.date);
  await assertPostableAccount(tx, opts.expenseAccountId, BILL_EXPENSE_RULE);
  const apAccount = await mappedAccount(tx, 'AP');
  const invoiceNumber = await generateDocumentNumber(tx, 'PI', opts.date, fiscalYear.id);
  const total = new Decimal(opts.amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

  const invoice = await tx.purchaseInvoice.create({
    data: {
      invoiceNumber,
      date: opts.date,
      dueDate: opts.dueDate ?? null,
      partyId: opts.partyId,
      grandTotal: total,
      outstanding: total,
      taxPct: 0,
      potongan: 0,
      biayaLain: 0,
      status: 'Submitted',
      notes: opts.notes || null,
      fiscalYearId: fiscalYear.id,
      createdBy: opts.userId,
      submittedAt: new Date(),
      items: {
        create: [
          {
            itemName: opts.itemName,
            itemType: opts.itemType,
            quantity: 1,
            unit: 'ls',
            rate: total,
            discount: 0,
            amount: total,
            taxPct: 0,
            pphPct: 0,
            potonganItem: 0,
            accountId: opts.expenseAccountId,
            description: opts.narration,
          },
        ],
      },
    },
    include: { supplier: true, items: true },
  });

  const jvNumber = `JV-${invoice.invoiceNumber}`;
  const jeItems = [
    {
      accountId: opts.expenseAccountId,
      partyId: null as string | null,
      debit: total,
      credit: 0,
      description: `${opts.narration}: ${invoice.invoiceNumber}`,
    },
    {
      accountId: apAccount.id,
      partyId: opts.partyId,
      debit: 0,
      credit: total,
      description: `Hutang: ${invoice.invoiceNumber}`,
    },
  ];

  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber: jvNumber,
      date: opts.date,
      narration: `${opts.narration} - ${invoice.supplier.name}`,
      status: 'Submitted',
      fiscalYearId: fiscalYear.id,
      createdBy: opts.userId,
      submittedAt: new Date(),
      items: { create: jeItems },
    },
  });

  await tx.accountingLedgerEntry.createMany({
    data: jeItems.map((it) => ({
      date: opts.date,
      accountId: it.accountId,
      partyId: it.partyId ?? null,
      debit: it.debit,
      credit: it.credit,
      referenceType: 'JournalEntry',
      referenceId: journalEntry.id,
      description: it.description,
      fiscalYearId: fiscalYear.id,
    })),
  });

  await updateBalancesForItems(
    tx,
    jeItems.map((i) => ({ accountId: i.accountId, debit: i.debit, credit: i.credit })),
  );
  await assertPartySideLocked(tx, opts.partyId, 'PAYABLE');
  await recalcPartyOutstanding(tx, opts.partyId);

  return { invoice, journalEntry };
}

/**
 * Soft-cancel JE + balikkan saldo (voidJournalInTx: ditolak bila tahun buku jurnal sudah ditutup).
 * Dipakai semua jalur pembatalan GA dan Pengajuan Pembayaran. `trail` (user + alasan) disimpan di jurnal.
 */
export async function cancelJournalInTx(tx: Tx, journalEntryId: string, trail?: CancelTrail) {
  const entry = await tx.journalEntry.findUnique({
    where: { id: journalEntryId },
    include: { items: true },
  });
  if (!entry) throw new BusinessError('Jurnal tidak ditemukan.');
  if (!(await voidJournalInTx(tx, entry, 'jurnal', trail))) return entry;

  const partyIds = Array.from(
    new Set(entry.items.map((i) => i.partyId).filter((p): p is string => !!p)),
  );
  for (const pid of partyIds) await recalcPartyOutstanding(tx, pid);
  return entry;
}

/**
 * Error code: cancelling a bill's purchase invoice needs the doc.cancel capability, as in the purchase
 * module. The name is from when only the service log asked for it; every bill kind answers with it.
 */
export const GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN = 'GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN';

export interface CancelGaBillOptions {
  /** Who cancels and why; stored on the voided journals. */
  trail?: CancelTrail;
  /** The caller holds doc.cancel, which /purchase/invoices/:id/cancel asks for. */
  canCancelInvoice?: boolean;
}

/**
 * Cancels the purchase invoice of a bill (locked by the caller), unless it is cancelled already. An old
 * bill may have an invoice and no journal link (its journal was cancelled on its own): it cancels too.
 */
async function cancelBillInvoiceInTx(tx: Tx, purchaseInvoiceId: string, opts: CancelGaBillOptions): Promise<void> {
  // The bill lock does not stop a payment, which locks the invoice row only: lock it before reading,
  // so a payment that got there first is seen here and one that comes later waits for this cancel.
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${purchaseInvoiceId} FOR UPDATE`;
  const inv = await tx.purchaseInvoice.findUnique({
    where: { id: purchaseInvoiceId },
    select: { id: true, grandTotal: true, outstanding: true, status: true, invoiceNumber: true },
  });
  if (!inv || inv.status === 'Cancelled') return;
  if (!opts.canCancelInvoice) {
    throw new BusinessError(
      `Membatalkan invoice ${inv.invoiceNumber} memerlukan hak batal dokumen (doc.cancel).`,
      GA_SERVICE_LOG_INVOICE_CANCEL_FORBIDDEN,
      403,
    );
  }
  if (!inv.outstanding.equals(inv.grandTotal)) {
    throw new BusinessError(
      `Invoice ${inv.invoiceNumber} sudah dibayar sebagian/lunas. Batalkan pembayarannya dulu di modul Pembayaran.`,
    );
  }
  // The purchase module's cancel: it also voids the invoice's price revision journals and checks
  // the period, returns, allocations and deposit applications. It voids the submit journal (the
  // bill's journalEntryId) too, so the caller's void finds it cancelled already.
  await cancelPurchaseInvoiceInTx(tx, inv.id, opts.trail);
}

// Vehicle tax / STNK / KIR

/**
 * Locks the bill row, as lockServiceLog does: pays, cancels, edits and deletes of one bill run one
 * after the other.
 */
export async function lockVehicleTax(tx: Tx, id: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM ga_vehicle_taxes WHERE id = ${id} FOR UPDATE`;
}

export async function payVehicleTaxInTx(tx: Tx, args: PayGaBillArgs) {
  await lockVehicleTax(tx, args.id);
  const tax = await tx.gaVehicleTax.findUnique({
    where: { id: args.id },
    include: { asset: { select: { code: true, name: true } } },
  });
  if (!tax) throw new BusinessError('Data pajak kendaraan tidak ditemukan.');
  if (isBillLinked(tax)) {
    throw new BusinessError('Pajak ini sudah dibayar/terjurnal. Batalkan dulu sebelum posting ulang.');
  }
  assertTaxNotPaidManually(tax); // its expense is in the GL already

  const amount = billAmountOf(args.amount, tax.amount?.toString() ?? 0, args.confirmFinalAmount);
  if (!(amount > 0)) throw new BusinessError('Nominal pajak harus lebih besar dari 0.');

  const date = paymentDateOf(args);

  const expenseAccountId = await expenseAccountIdOf(tx, args.accountId, ACC_VEHICLE_TAX);

  const plat = tax.asset?.name ?? tax.asset?.code ?? '-';
  const label = `${tax.type.replace(/_/g, ' ')} ${plat} TA ${tax.periodYear}`;
  const narration = `Pembayaran ${label}`;

  let journalEntryId: string;
  let purchaseInvoiceId: string | null = null;
  let creditAccountId: string | null = null;

  if (args.method === 'PURCHASE_INVOICE') {
    if (!args.partyId) throw new BusinessError('Supplier wajib dipilih untuk jalur Invoice Pembelian.');
    const { invoice, journalEntry } = await createExpensePurchaseInvoice(tx, {
      date,
      dueDate: billDueDateOf(args),
      partyId: args.partyId,
      expenseAccountId,
      amount,
      itemName: label,
      itemType: 'service',
      narration,
      notes: args.notes ?? tax.notes,
      userId: args.userId,
    });
    journalEntryId = journalEntry.id;
    purchaseInvoiceId = invoice.id;
    creditAccountId = (await mappedAccount(tx, 'AP')).id;
  } else {
    const cashAccountId = await cashAccountIdOf(tx, args.creditAccountId);
    const je = await createSimpleJournal(tx, {
      date,
      narration,
      debitAccountId: expenseAccountId,
      creditAccountId: cashAccountId,
      amount,
      userId: args.userId,
    });
    journalEntryId = je.id;
    creditAccountId = cashAccountId;
  }

  return tx.gaVehicleTax.update({
    where: { id: tax.id },
    data: {
      status: 'PAID',
      paidAt: date,
      paidAmount: amount,
      paidById: args.userId,
      journalEntryId,
      purchaseInvoiceId,
      accountId: expenseAccountId,
      creditAccountId,
    },
  });
}

export async function cancelVehicleTaxPaymentInTx(tx: Tx, id: string, opts: CancelGaBillOptions = {}) {
  await lockVehicleTax(tx, id);
  const tax = await tx.gaVehicleTax.findUnique({ where: { id } });
  if (!tax) throw new BusinessError('Data pajak kendaraan tidak ditemukan.');
  if (!isBillLinked(tax)) throw new BusinessError('Pajak ini belum memiliki jurnal.');

  if (tax.purchaseInvoiceId) await cancelBillInvoiceInTx(tx, tax.purchaseInvoiceId, opts);
  if (tax.journalEntryId) await cancelJournalInTx(tx, tax.journalEntryId, opts.trail);

  return tx.gaVehicleTax.update({
    where: { id },
    data: {
      status: 'IN_PROCESS',
      paidAt: null,
      paidAmount: null,
      paidById: null,
      journalEntryId: null,
      purchaseInvoiceId: null,
    },
  });
}

// Service log (purchase invoice path; the journal path is in gaVehicleServiceJournal)

export async function payServiceLogViaInvoiceInTx(tx: Tx, args: PayGaBillArgs) {
  // Log row first, as the direct post does: a post racing this one sees the other's journal.
  await lockServiceLog(tx, args.id);
  const log = await tx.gaVehicleServiceLog.findUnique({
    where: { id: args.id },
    include: { asset: { select: { code: true, name: true } } },
  });
  if (!log) throw new BusinessError('Service log tidak ditemukan.');
  if (isBillLinked(log)) {
    throw new BusinessError('Service log ini sudah terjurnal. Batalkan dulu sebelum posting ulang.');
  }
  if (log.source !== 'EAM') {
    throw new BusinessError(
      `Service log bersumber "${log.source}" (data historis) tidak dapat diposting karena nilainya sudah tercatat di buku besar lewat input manual.`,
    );
  }
  if (!args.partyId) throw new BusinessError('Supplier/bengkel wajib dipilih untuk jalur Invoice Pembelian.');

  const amount = billAmountOf(args.amount, log.biaya?.toString() ?? 0, args.confirmFinalAmount);
  if (!(amount > 0)) throw new BusinessError('Biaya service harus lebih besar dari 0.');

  const date = paymentDateOf(args);
  const expenseAccountId = await expenseAccountIdOf(tx, args.accountId, ACC_VEHICLE_MAINTENANCE);

  const plat = log.asset?.name ?? log.asset?.code ?? '-';
  const narration = `Biaya service kendaraan ${plat}: ${log.deskripsi}`;

  const { invoice, journalEntry } = await createExpensePurchaseInvoice(tx, {
    date,
    dueDate: billDueDateOf(args),
    partyId: args.partyId,
    expenseAccountId,
    amount,
    itemName: `Service ${plat}: ${log.deskripsi}`.slice(0, 200),
    itemType: 'service',
    narration,
    notes: args.notes ?? null,
    userId: args.userId,
  });

  const apAccount = await mappedAccount(tx, 'AP');

  const billed = await tx.gaVehicleServiceLog.update({
    where: { id: log.id },
    data: {
      journalEntryId: journalEntry.id,
      purchaseInvoiceId: invoice.id,
      accountId: expenseAccountId,
      creditAccountId: apAccount.id,
    },
  });
  // The log keeps its own cost, which may differ from what was billed.
  return { ...billed, postedAmount: invoice.grandTotal.toFixed(2) };
}

export async function cancelServiceLogInvoiceInTx(tx: Tx, id: string, opts: CancelGaBillOptions = {}) {
  await lockServiceLog(tx, id);
  const log = await tx.gaVehicleServiceLog.findUnique({ where: { id } });
  if (!log) throw new BusinessError('Service log tidak ditemukan.');
  if (!isBillLinked(log)) throw new BusinessError('Service log ini belum memiliki jurnal.');

  if (log.purchaseInvoiceId) await cancelBillInvoiceInTx(tx, log.purchaseInvoiceId, opts);
  if (log.journalEntryId) await cancelJournalInTx(tx, log.journalEntryId, opts.trail);

  return tx.gaVehicleServiceLog.update({
    where: { id },
    data: { journalEntryId: null, purchaseInvoiceId: null },
  });
}

// Material request (spare parts)

/** Locks the bill row (see lockVehicleTax). */
export async function lockMaterialRequest(tx: Tx, id: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM ga_material_requests WHERE id = ${id} FOR UPDATE`;
}

export async function payMaterialRequestInTx(tx: Tx, args: PayGaBillArgs) {
  await lockMaterialRequest(tx, args.id);
  const mr = await tx.gaMaterialRequest.findUnique({
    where: { id: args.id },
    include: {
      items: true,
      asset: { select: { code: true, name: true } },
    },
  });
  if (!mr) throw new BusinessError('Material Request tidak ditemukan.');
  if (isBillLinked(mr)) {
    throw new BusinessError('MR ini sudah terjurnal. Batalkan dulu sebelum posting ulang.');
  }
  if (!['APPROVED', 'FULFILLED'].includes(mr.status)) {
    throw new BusinessError(
      `MR berstatus ${mr.status} belum bisa dibayar. Hanya MR APPROVED atau FULFILLED yang masuk antrian keuangan.`,
    );
  }

  const itemsTotal = mr.items.reduce(
    (s, it) => s.plus(new Decimal(it.unitPrice.toString()).times(it.quantity.toString())),
    new Decimal(0),
  );
  const amount = billAmountOf(args.amount, itemsTotal, args.confirmFinalAmount);
  if (!(amount > 0)) {
    throw new BusinessError('Total nilai MR harus lebih besar dari 0. Lengkapi harga satuan di item MR dulu.');
  }

  const date = paymentDateOf(args);
  const expenseAccountId = await expenseAccountIdOf(tx, args.accountId, ACC_VEHICLE_MAINTENANCE);

  const target = mr.asset?.name ?? mr.machineTarget ?? '-';
  const narration = `Pengadaan sparepart ${mr.code}: ${target}`;

  let journalEntryId: string;
  let purchaseInvoiceId: string | null = null;
  let creditAccountId: string | null = null;

  if (args.method === 'PURCHASE_INVOICE') {
    if (!args.partyId) throw new BusinessError('Supplier wajib dipilih untuk jalur Invoice Pembelian.');
    const { invoice, journalEntry } = await createExpensePurchaseInvoice(tx, {
      date,
      dueDate: billDueDateOf(args),
      partyId: args.partyId,
      expenseAccountId,
      amount,
      itemName: `Sparepart ${mr.code}`,
      itemType: 'product',
      narration,
      notes: args.notes ?? mr.notes,
      userId: args.userId,
    });
    journalEntryId = journalEntry.id;
    purchaseInvoiceId = invoice.id;
    creditAccountId = (await mappedAccount(tx, 'AP')).id;
  } else {
    const cashAccountId = await cashAccountIdOf(tx, args.creditAccountId);
    const je = await createSimpleJournal(tx, {
      date,
      narration,
      debitAccountId: expenseAccountId,
      creditAccountId: cashAccountId,
      amount,
      userId: args.userId,
    });
    journalEntryId = je.id;
    creditAccountId = cashAccountId;
  }

  return tx.gaMaterialRequest.update({
    where: { id: mr.id },
    data: {
      status: 'PAID',
      paidAt: date,
      paidAmount: amount,
      paidById: args.userId,
      journalEntryId,
      purchaseInvoiceId,
      glAccountId: expenseAccountId,
      creditAccountId,
    },
  });
}

export async function cancelMaterialRequestPaymentInTx(tx: Tx, id: string, opts: CancelGaBillOptions = {}) {
  await lockMaterialRequest(tx, id);
  const mr = await tx.gaMaterialRequest.findUnique({ where: { id } });
  if (!mr) throw new BusinessError('Material Request tidak ditemukan.');
  if (!isBillLinked(mr)) throw new BusinessError('MR ini belum memiliki jurnal.');

  if (mr.purchaseInvoiceId) await cancelBillInvoiceInTx(tx, mr.purchaseInvoiceId, opts);
  if (mr.journalEntryId) await cancelJournalInTx(tx, mr.journalEntryId, opts.trail);

  // Kembalikan ke status sebelum bayar. FULFILLED kalau semua item sudah diterima.
  const items = await tx.gaMaterialRequestItem.findMany({ where: { materialRequestId: id } });
  const allReceived =
    items.length > 0 && items.every((it) => Number(it.receivedQty) >= Number(it.quantity));

  return tx.gaMaterialRequest.update({
    where: { id },
    data: {
      status: allReceived ? 'FULFILLED' : 'APPROVED',
      paidAt: null,
      paidAmount: null,
      paidById: null,
      journalEntryId: null,
      purchaseInvoiceId: null,
    },
  });
}
