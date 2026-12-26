// Guards for records that carry a GA/EAM bill (vehicle tax, service log, material request). Once the
// bill is posted, its journal or purchase invoice holds the values: the record keeps them, and stays,
// until the bill is cancelled in the EAM bill queue (services/gaFinance.ts).
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code (409): the bill is posted; cancel it in the EAM bill queue first. */
export const GA_BILL_POSTED = 'GA_BILL_POSTED';

/** Error code (409): the tax was paid and recorded by hand in finance, so there is no bill to cancel. */
export const GA_TAX_PAID_MANUALLY = 'GA_TAX_PAID_MANUALLY';

export interface BillLinks {
  journalEntryId: string | null;
  purchaseInvoiceId: string | null;
}

export const isBillLinked = (bill: BillLinks): boolean => bill.journalEntryId !== null || bill.purchaseInvoiceId !== null;

/** PAID without a journal or invoice link: finance recorded the payment by hand, and posting it again doubles the expense. */
export function assertTaxNotPaidManually(tax: BillLinks & { status: string }): void {
  if (tax.status !== 'PAID' || isBillLinked(tax)) return;
  throw new BusinessError(
    'Pajak ini sudah dibayar dan dicatat manual di keuangan, jadi jenis, tahun, nominal, tanggal bayar, dan statusnya tidak bisa diubah, dan datanya tidak bisa dihapus atau diposting lagi. Koreksi lewat jurnal manual di keuangan.',
    GA_TAX_PAID_MANUALLY,
    409,
  );
}

/** Error code (409): the amount is not the bill's, and nobody confirmed that it is the final one. */
export const GA_BILL_AMOUNT_DIFFERS = 'GA_BILL_AMOUNT_DIFFERS';

const rupiah = (v: Decimal): string => `Rp ${v.toNumber().toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;

/**
 * The amount a bill is posted with: `sent`, or the bill's own. Posting settles the whole bill, so another
 * amount than the bill's is refused until it is confirmed as the final one (14.116). A bill without an
 * amount has nothing to differ from.
 */
export function billAmountOf(sent: number | null | undefined, billed: Decimal.Value, confirmed: boolean | undefined): number {
  const bill = new Decimal(billed).toDecimalPlaces(2);
  const amount = new Decimal(sent ?? bill).toDecimalPlaces(2);
  if (confirmed || !bill.gt(0) || amount.equals(bill)) return amount.toNumber();
  const difference = amount.minus(bill);
  const consequence = difference.lt(0)
    ? `selisih ${rupiah(difference.abs())} tidak ditagih lagi`
    : `selisih lebih ${rupiah(difference)} ikut dibebankan`;
  throw new BusinessError(
    `Nominal ${rupiah(amount)} berbeda dari nilai tagihan ${rupiah(bill)}. Tagihan akan selesai dengan nominal itu dan ${consequence}. Konfirmasi dulu bahwa ini memang nilai akhirnya. Untuk bayar bertahap, pakai metode Invoice Pembelian dengan nilai penuh, lalu catat tiap pembayarannya di menu Transaksi Kas & Bank.`,
    GA_BILL_AMOUNT_DIFFERS,
    409,
  );
}

const dayOf = (value: Date | string | null | undefined): string | null => (value ? new Date(value).toISOString().slice(0, 10) : null);

/** Whether a sent date is the stored day (dates are stored at UTC midnight of the typed day). */
export const sameDay = (sent: string | null, stored: Date | null): boolean => dayOf(sent) === dayOf(stored);

export const sameAmount = (sent: number | null, stored: Prisma.Decimal | null): boolean =>
  sent === null || stored === null ? sent === stored : stored.equals(sent);

/** Number of the document that posted the bill: the invoice when there is one, else the journal. */
async function postingNumber(tx: Tx, bill: BillLinks): Promise<string> {
  if (bill.purchaseInvoiceId) {
    const invoice = await tx.purchaseInvoice.findUnique({ where: { id: bill.purchaseInvoiceId }, select: { invoiceNumber: true } });
    return invoice?.invoiceNumber ?? bill.purchaseInvoiceId;
  }
  const journal = await tx.journalEntry.findUnique({ where: { id: bill.journalEntryId! }, select: { entryNumber: true } });
  return journal?.entryNumber ?? bill.journalEntryId!;
}

/**
 * Throws 409 when the bill is posted. `message` gets the invoice or journal number and must name the
 * cancel action. The caller holds the bill row lock, so a pay cannot post it after this check.
 */
export async function assertBillNotPosted(tx: Tx, bill: BillLinks, message: (number: string) => string): Promise<void> {
  if (!isBillLinked(bill)) return;
  throw new BusinessError(message(await postingNumber(tx, bill)), GA_BILL_POSTED, 409);
}

/**
 * Deletes assets, which cascades to their taxes and service logs: refused for the whole batch while one
 * of those has a posted bill or is a tax paid by hand. Material requests only lose the link to the
 * asset, so they do not block.
 */
export async function deleteGaAssetsInTx(tx: Tx, ids: string[]): Promise<void> {
  // The asset lock keeps out new taxes and logs, the bill locks make a pay in progress finish first.
  await tx.$queryRaw`SELECT id FROM ga_assets WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM ga_vehicle_taxes WHERE asset_id = ANY(${ids}) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM ga_vehicle_service_logs WHERE asset_id = ANY(${ids}) ORDER BY id FOR UPDATE`;

  const posted = { some: { OR: [{ journalEntryId: { not: null } }, { purchaseInvoiceId: { not: null } }] } };
  const blocked = await tx.gaAsset.findMany({
    where: { id: { in: ids }, OR: [{ vehicleTaxes: posted }, { vehicleServiceLogs: posted }] },
    select: { code: true },
    orderBy: { code: 'asc' },
  });
  if (blocked.length > 0) {
    throw new BusinessError(
      `Aset ${blocked.map((a) => a.code).join(', ')} punya tagihan pajak atau service yang sudah diposting. Batalkan dulu tagihannya lewat Pengajuan Pembayaran → Tagihan EAM sebelum menghapus.`,
      GA_BILL_POSTED,
      409,
    );
  }
  const paidManually = await tx.gaAsset.findMany({
    where: { id: { in: ids }, vehicleTaxes: { some: { status: 'PAID' } } },
    select: { code: true },
    orderBy: { code: 'asc' },
  });
  if (paidManually.length > 0) {
    throw new BusinessError(
      `Aset ${paidManually.map((a) => a.code).join(', ')} punya pajak yang sudah dibayar dan dicatat manual di keuangan, jadi tidak bisa dihapus. Ubah status asetnya bila sudah tidak dipakai.`,
      GA_TAX_PAID_MANUALLY,
      409,
    );
  }
  await tx.gaAsset.deleteMany({ where: { id: { in: ids } } });
}
