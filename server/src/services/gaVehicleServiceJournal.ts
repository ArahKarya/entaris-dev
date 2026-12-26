import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessDayOf } from '../utils/businessDate';
import { voidJournalInTx } from '../utils/journalCancel';
import { mappedAccount } from './systemAccounts';
import { can } from './permissionService';
import { PR_MODULE } from './paymentRequestRules';
import { postJournal } from './ledger/postJournal';
import { GA_VEHICLE_RULE } from './ledger/accountGuard';

/**
 * Post EAM vehicle service cost: DR expense (default 6.7) / CR an account mapped to CASH, through
 * postJournal under GA_VEHICLE_RULE (E7-R6). One journal per service log (unique journal_entry_id);
 * imported logs (source != 'EAM') are never posted because they are already in the GL, and a log
 * billed on a purchase invoice is posted and cancelled only through the EAM bill queue
 * (services/gaFinance.ts). Posting or cancelling here needs payment_request edit
 * (assertCanPostVehicleJournal), the same right as the EAM bill queue.
 */

export const DEFAULT_VEHICLE_EXPENSE_ACCOUNT = '6.7'; // Beban Pemeliharaan Kendaraan
export const FUEL_EXPENSE_ACCOUNT = '6.3'; // Beban Bensin, Parkir, Tol Kendaraan

export const GA_VEHICLE_JOURNAL_FORBIDDEN = 'GA_VEHICLE_JOURNAL_FORBIDDEN';
export const GA_VEHICLE_LOG_INVOICED = 'GA_VEHICLE_LOG_INVOICED';
/** Error code: the caller asked for an amount or date other than the log's own; the journal posts only those. */
export const GA_VEHICLE_JOURNAL_VALUE_FIXED = 'GA_VEHICLE_JOURNAL_VALUE_FIXED';

export interface PostVehicleServiceJournalArgs {
  serviceLogId: string;
  accountId?: string | null; // akun beban (debit)
  creditAccountId?: string | null; // akun kas/bank (kredit)
  userId: string;
  /** Amount/date the caller showed the user (bill queue); refused unless equal to the log's biaya/tanggal. */
  expected?: { amount?: number | null; date?: string | null };
}

/** Throws 403 unless the role may edit payment requests (copy of requireFinance, routes/paymentRequestEam.ts). */
export async function assertCanPostVehicleJournal(roleKey: string | undefined): Promise<void> {
  let allowed = false;
  try {
    allowed = !!roleKey && (await can(roleKey, PR_MODULE, 'edit'));
  } catch {
    // a failed permission lookup denies, as requireFinance does
  }
  if (!allowed) {
    throw new BusinessError(
      'Posting dan pembatalan jurnal servis kendaraan hanya untuk pemegang izin ubah Pengajuan Pembayaran.',
      GA_VEHICLE_JOURNAL_FORBIDDEN,
      403,
    );
  }
}

async function resolveAccountByNumber(tx: Prisma.TransactionClient, accountNumber: string) {
  const acc = await tx.account.findFirst({
    where: { accountNumber, isGroup: false },
    select: { id: true, accountNumber: true, name: true },
  });
  if (!acc) {
    throw new BusinessError(
      `Akun ${accountNumber} tidak ditemukan di COA. Pilih akun secara manual.`,
    );
  }
  return acc;
}

/**
 * Locks the service log row. Every writer of its journal or invoice link takes it first (the posts
 * and cancels here, the EAM bill queue invoice path in gaFinance.ts, the log edit and delete
 * routes), so two of them on one log run one after the other.
 */
export async function lockServiceLog(tx: Prisma.TransactionClient, serviceLogId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM ga_vehicle_service_logs WHERE id = ${serviceLogId} FOR UPDATE`;
}

/** Refuses a log billed on a purchase invoice: its journal is the invoice's, undone with the invoice. */
async function assertNotInvoiced(
  tx: Prisma.TransactionClient,
  purchaseInvoiceId: string | null,
): Promise<void> {
  if (!purchaseInvoiceId) return;
  const inv = await tx.purchaseInvoice.findUnique({
    where: { id: purchaseInvoiceId },
    select: { invoiceNumber: true },
  });
  throw new BusinessError(
    `Service log ini ditagih lewat Invoice pembelian ${inv?.invoiceNumber ?? purchaseInvoiceId}. Posting dan pembatalannya lewat Pengajuan Pembayaran → Tagihan EAM.`,
    GA_VEHICLE_LOG_INVOICED,
  );
}

/** The journal always posts the log's biaya on its tanggal; another amount or date is refused, never dropped. */
function assertExpectedValues(biaya: Prisma.Decimal, tanggal: Date, expected: PostVehicleServiceJournalArgs['expected']) {
  if (expected?.amount != null && !biaya.equals(new Prisma.Decimal(String(expected.amount)))) {
    throw new BusinessError(
      'Jurnal service kendaraan selalu memakai biaya service log. Ubah biaya di service log, atau pakai metode Invoice.',
      GA_VEHICLE_JOURNAL_VALUE_FIXED,
    );
  }
  // tanggal is stored at UTC midnight of the typed day; the bill queue shows that day.
  const day = expected?.date?.slice(0, 10);
  if (day && day !== tanggal.toISOString().slice(0, 10) && day !== businessDayOf(tanggal)) {
    throw new BusinessError(
      'Jurnal service kendaraan selalu bertanggal service log. Ubah tanggal di service log, atau pakai metode Invoice.',
      GA_VEHICLE_JOURNAL_VALUE_FIXED,
    );
  }
}

/**
 * Membuat jurnal untuk sebuah service log. Dipanggil di dalam transaksi.
 * Mengembalikan JournalEntry yang dibuat.
 */
export async function postVehicleServiceJournalInTx(
  tx: Prisma.TransactionClient,
  args: PostVehicleServiceJournalArgs,
) {
  await lockServiceLog(tx, args.serviceLogId);
  const log = await tx.gaVehicleServiceLog.findUnique({
    where: { id: args.serviceLogId },
    include: {
      asset: { select: { code: true, name: true } },
    },
  });
  if (!log) throw new BusinessError('Service log tidak ditemukan.');

  await assertNotInvoiced(tx, log.purchaseInvoiceId);
  if (log.journalEntryId) {
    throw new BusinessError(
      'Service log ini sudah memiliki jurnal. Batalkan jurnal lama sebelum posting ulang.',
    );
  }
  if (log.source !== 'EAM') {
    throw new BusinessError(
      `Service log bersumber "${log.source}" (data historis) tidak dapat diposting ke jurnal karena nilainya sudah tercatat di buku besar lewat input manual.`,
    );
  }

  const biaya = log.biaya ?? new Prisma.Decimal(0);
  if (!biaya.gt(0)) {
    throw new BusinessError('Biaya service harus lebih besar dari 0 untuk diposting ke jurnal.');
  }
  assertExpectedValues(biaya, log.tanggal, args.expected);

  const debitAccountId = args.accountId || (await resolveAccountByNumber(tx, DEFAULT_VEHICLE_EXPENSE_ACCOUNT)).id;
  const creditAccountId = args.creditAccountId || (await mappedAccount(tx, 'CASH')).id;
  if (debitAccountId === creditAccountId) {
    throw new BusinessError('Akun beban dan akun sumber dana tidak boleh sama.');
  }

  const plat = log.asset?.name ?? log.asset?.code ?? '-';
  const narration = `Biaya service kendaraan ${plat}: ${log.deskripsi}${log.bengkel ? ` (${log.bengkel})` : ''}`;

  // Debit under GA_VEHICLE_RULE.debit (EXPENSE), credit under GA_VEHICLE_RULE.credit (mapped CASH).
  const { journal } = await postJournal(tx, {
    date: new Date(log.tanggal),
    narration,
    lines: [
      { accountId: debitAccountId, debit: biaya, credit: 0, description: narration },
      { accountId: creditAccountId, debit: 0, credit: biaya, description: narration },
    ],
    sourceType: 'SYSTEM_DOC',
    createdBy: args.userId,
    accountRule: GA_VEHICLE_RULE.debit,
    lineRules: new Map([[creditAccountId, GA_VEHICLE_RULE.credit]]),
    partyRule: 'strict',
  });

  await tx.gaVehicleServiceLog.update({
    where: { id: log.id },
    data: {
      journalEntryId: journal.id,
      accountId: debitAccountId,
      creditAccountId,
    },
  });

  return journal;
}

/**
 * Membatalkan jurnal sebuah service log (soft-cancel, konsisten dgn jalur ERP lain; ditolak bila
 * tahun buku jurnalnya sudah ditutup)
 * lalu melepas tautan di service log agar bisa diposting ulang.
 */
export async function cancelVehicleServiceJournalInTx(
  tx: Prisma.TransactionClient,
  serviceLogId: string,
) {
  await lockServiceLog(tx, serviceLogId);
  const log = await tx.gaVehicleServiceLog.findUnique({
    where: { id: serviceLogId },
    select: { id: true, journalEntryId: true, purchaseInvoiceId: true },
  });
  if (!log) throw new BusinessError('Service log tidak ditemukan.');
  // Voiding the invoice's journal here would leave the invoice Submitted with its full outstanding (G-31).
  await assertNotInvoiced(tx, log.purchaseInvoiceId);
  if (!log.journalEntryId) throw new BusinessError('Service log ini belum memiliki jurnal.');

  const entry = await tx.journalEntry.findUnique({
    where: { id: log.journalEntryId },
    include: { items: true },
  });
  if (!entry) throw new BusinessError('Jurnal tidak ditemukan.');

  // Rejected when the journal's fiscal year is closed; an already cancelled journal is only unlinked.
  await voidJournalInTx(tx, entry);

  await tx.gaVehicleServiceLog.update({
    where: { id: log.id },
    data: { journalEntryId: null },
  });

  return entry;
}
