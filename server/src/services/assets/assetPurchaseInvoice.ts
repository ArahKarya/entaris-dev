// Fixed assets bought through a Purchase Invoice (E8-R4, plan step 10 §2.4, PR-10.A5). A line booked to a
// fixed asset account (PURCHASE_ASSET_LINE_RULE) debits it in JV-<invoice>; the assets are registered from
// the invoice afterwards (acquisition source LINK_PI), several per line when one line buys several. The
// assets of one invoice never cost more than that journal debits to their account, and while one is
// registered the invoice cannot be cancelled. The price of such a line is never revised: a revision
// posts on its own day, while the register counts the whole cost from the invoice journal's day, so the
// two would differ on every date in between. The line has no inventory item, so a purchase return never
// takes it (PURCHASE_RETURN_SERVICE_LINE).

import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { loadAllowedRoleAccounts, PURCHASE_ASSET_LINE_RULE } from '../ledger/accountGuard';
import { ASSET_CANCELLED, assetNumbersText } from './assetJournalLink';
import { rupiah } from './fixedAssetOpening';
import { lastCostJournalDay, type DepreciationStart } from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** Error code: a registered fixed asset has its cost from this Purchase Invoice. */
export const PI_LINE_HAS_FIXED_ASSET = 'PI_LINE_HAS_FIXED_ASSET';
/** Error code: a price revision names a line on a fixed asset account. */
export const PI_ASSET_LINE_NOT_REVISABLE = 'PI_ASSET_LINE_NOT_REVISABLE';
export const ACQUISITION_INVOICE_NOT_FOUND = 'ACQUISITION_INVOICE_NOT_FOUND';
/** Error code: the invoice is a draft or cancelled, or has no active purchase journal. */
export const ACQUISITION_INVOICE_INACTIVE = 'ACQUISITION_INVOICE_INACTIVE';
/** Error code: no line of the invoice is booked to the asset's account. */
export const ACQUISITION_INVOICE_NO_ASSET_LINE = 'ACQUISITION_INVOICE_NO_ASSET_LINE';
/** Error code: the invoice is dated after the asset's first depreciation entry. */
export const ACQUISITION_INVOICE_TOO_LATE = 'ACQUISITION_INVOICE_TOO_LATE';
/** Error code: the assets of the invoice would cost more than it booked to their account. */
export const ACQUISITION_EXCEEDS_INVOICE = 'ACQUISITION_EXCEEDS_INVOICE';

const INACTIVE_STATUSES: readonly string[] = ['Draft', 'Cancelled'];
const purchaseJournalNumber = (invoiceNumber: string): string => `JV-${invoiceNumber}`;

interface InvoiceRef {
  id: string;
  invoiceNumber: string;
}

/** What the active purchase journal of the invoice debits net to each of `accountIds`. */
async function bookedByAccount(db: Tx, invoice: InvoiceRef, accountIds: readonly string[]): Promise<Map<string, Decimal>> {
  const rows = await db.journalItem.groupBy({
    by: ['accountId'],
    where: {
      accountId: { in: [...accountIds] },
      journalEntry: { entryNumber: purchaseJournalNumber(invoice.invoiceNumber), status: 'Submitted', reversedById: null },
    },
    _sum: { debit: true, credit: true },
  });
  return new Map(rows.map((r) => [r.accountId, new Decimal(r._sum.debit?.toString() ?? 0).minus(r._sum.credit?.toString() ?? 0)]));
}

/** The lines booked to an account of their own; the others end up in inventory. */
const ownAccountLines = (purchaseInvoiceId: string) =>
  ({ purchaseInvoiceId, inventoryItemId: null, goodsReceiptItemId: null, isLandedCost: false }) satisfies Prisma.PurchaseInvoiceItemWhereInput;

const registeredFrom = (purchaseInvoiceId: string) =>
  ({ acquisitionPurchaseInvoiceId: purchaseInvoiceId, status: { not: ASSET_CANCELLED } }) satisfies Prisma.FixedAssetWhereInput;

interface PurchaseInvoiceClaim {
  purchaseInvoiceId: string;
  assetAccountId: string;
  cost: Decimal;
  /** Day of the asset's first depreciation entry, `YYYY-MM-DD`; null without a schedule. */
  firstEntryDay: string | null;
  start: DepreciationStart;
  /** Cost that assets handled in the same transaction, but not stored yet, take from this invoice and account. */
  alsoClaimed: Decimal;
}

/**
 * Locks the invoice and its journal, checks that the invoice booked `cost` more to the asset account
 * than the assets registered from it already cost, and returns that journal with its day. A cancel locks
 * the invoice row first too, so whichever comes second sees the other committed.
 */
export async function claimPurchaseInvoice(
  tx: Tx, { purchaseInvoiceId, assetAccountId, cost, firstEntryDay, start, alsoClaimed }: PurchaseInvoiceClaim,
): Promise<{ journalEntryId: string; journalDay: string }> {
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${purchaseInvoiceId} FOR UPDATE`;
  const invoice = await tx.purchaseInvoice.findUnique({ where: { id: purchaseInvoiceId }, select: { id: true, invoiceNumber: true, status: true } });
  if (!invoice) throw new BusinessError('Invoice pembelian tidak ditemukan.', ACQUISITION_INVOICE_NOT_FOUND);
  const entryNumber = purchaseJournalNumber(invoice.invoiceNumber);
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE entry_number = ${entryNumber} FOR UPDATE`;
  const journal = await tx.journalEntry.findUnique({ where: { entryNumber }, select: { id: true, date: true, status: true, reversedById: true } });
  if (INACTIVE_STATUSES.includes(invoice.status) || !journal || journal.status !== 'Submitted' || journal.reversedById) {
    throw new BusinessError(
      `Invoice ${invoice.invoiceNumber} masih Draft, sudah dibatalkan, atau tidak punya jurnal aktif, jadi asetnya tidak bisa didaftarkan dari sana.`,
      ACQUISITION_INVOICE_INACTIVE,
    );
  }
  if ((await tx.purchaseInvoiceItem.count({ where: { ...ownAccountLines(invoice.id), accountId: assetAccountId } })) === 0) {
    throw new BusinessError(
      `Invoice ${invoice.invoiceNumber} tidak punya baris di akun aset ini. Pilih akun aset yang dipakai baris Invoice-nya.`,
      ACQUISITION_INVOICE_NO_ASSET_LINE,
    );
  }
  // The register counts the asset from the journal's day; an earlier entry would be in the ledger only.
  const journalDay = businessDayOf(journal.date);
  if (firstEntryDay !== null && journalDay > lastCostJournalDay(firstEntryDay, start)) {
    throw new BusinessError(
      start === 'PURCHASE_MONTH'
        ? `Invoice ${invoice.invoiceNumber} bertanggal ${journalDay}, sesudah bulan pertama penyusutan aset ini (${firstEntryDay.slice(0, 7)}). Isi tanggal perolehan di bulan Invoice itu atau sesudahnya.`
        : `Invoice ${invoice.invoiceNumber} bertanggal ${journalDay}, sesudah penyusutan pertama aset ini (${firstEntryDay}). Isi tanggal perolehan di bulan Invoice itu atau sesudahnya.`,
      ACQUISITION_INVOICE_TOO_LATE,
    );
  }

  const registered = await tx.fixedAsset.aggregate({ where: { ...registeredFrom(invoice.id), assetAccountId }, _sum: { acquisitionCost: true } });
  const booked = (await bookedByAccount(tx, invoice, [assetAccountId])).get(assetAccountId) ?? new Decimal(0);
  const left = Decimal.max(booked.minus(registered._sum.acquisitionCost?.toString() ?? 0).minus(alsoClaimed), 0);
  if (cost.greaterThan(left)) {
    throw new BusinessError(
      `Invoice ${invoice.invoiceNumber} mencatat Rp ${rupiah(booked)} di akun aset ini dan yang belum didaftarkan tinggal Rp ${rupiah(left)}, kurang dari harga perolehan Rp ${rupiah(cost)}.`,
      ACQUISITION_EXCEEDS_INVOICE,
    );
  }
  return { journalEntryId: journal.id, journalDay };
}

/** Numbers of the assets registered from the invoice, on `accountIds` when given; null without any. */
async function registeredNumbers(tx: Tx, invoiceId: string, accountIds?: readonly string[]): Promise<string | null> {
  const assets = await tx.fixedAsset.findMany({
    where: { ...registeredFrom(invoiceId), ...(accountIds ? { assetAccountId: { in: [...accountIds] } } : {}) },
    select: { assetNumber: true },
    orderBy: { assetNumber: 'asc' },
  });
  return assets.length > 0 ? assetNumbersText(assets) : null;
}

/**
 * Refuses (PI_LINE_HAS_FIXED_ASSET, naming the assets) to cancel the invoice while an asset registered
 * from it is not Cancelled. The caller holds the invoice row.
 */
export async function assertNoRegisteredAssets(tx: Tx, invoice: InvoiceRef): Promise<void> {
  const numbers = await registeredNumbers(tx, invoice.id);
  if (numbers === null) return;
  throw new BusinessError(
    `Invoice ${invoice.invoiceNumber} mencatat perolehan aset tetap ${numbers}, jadi tidak bisa dibatalkan. Batalkan dulu pendaftaran asetnya.`,
    PI_LINE_HAS_FIXED_ASSET,
  );
}

/**
 * Refuses a price revision that names a fixed asset line (see the header); `accountIds` are the accounts
 * of the revised lines without item. A registered asset is named first (PI_LINE_HAS_FIXED_ASSET), also when
 * its account has lost the role since; the others are refused with PI_ASSET_LINE_NOT_REVISABLE. The
 * caller holds the invoice row.
 */
export async function assertNoAssetLineRevised(tx: Tx, invoice: InvoiceRef, accountIds: readonly string[]): Promise<void> {
  if (accountIds.length === 0) return;
  const numbers = await registeredNumbers(tx, invoice.id, accountIds);
  if (numbers !== null) {
    throw new BusinessError(
      `Baris aset di Invoice ${invoice.invoiceNumber} sudah terdaftar sebagai aset tetap ${numbers}, jadi harganya tidak bisa direvisi. Batalkan pendaftaran asetnya, lalu batalkan Invoice dan buat ulang dengan harga yang benar.`,
      PI_LINE_HAS_FIXED_ASSET,
    );
  }
  const assetAccounts = await loadAllowedRoleAccounts(tx, [PURCHASE_ASSET_LINE_RULE]);
  if (!accountIds.some((id) => assetAccounts.has(id))) return;
  throw new BusinessError(
    `Harga baris aset tetap di Invoice ${invoice.invoiceNumber} tidak bisa direvisi: register aset mencatat harganya sejak tanggal Invoice. Batalkan Invoice lalu buat ulang dengan harga yang benar. Bila periodenya sudah ditutup, catat selisihnya di Invoice baru: kenaikan di akun aset sebagai aset tambahan, penurunan di akun beban.`,
    PI_ASSET_LINE_NOT_REVISABLE,
  );
}

/** One fixed asset account the invoice is booked to; amounts as numbers for the response. */
export interface InvoiceAssetAccount {
  accountId: string;
  accountNumber: string;
  name: string;
  itemNames: string[];
  booked: number;
  /** Cost of the assets registered from the invoice on this account. */
  registered: number;
  left: number;
}

export interface InvoiceFixedAssets {
  accounts: InvoiceAssetAccount[];
  assets: Array<{ id: string; assetNumber: string; name: string; acquisitionCost: number; status: string }>;
}

/** The fixed asset lines of an invoice per account, with what can still be registered from them (GET /purchase/invoices/:id). */
export async function purchaseInvoiceFixedAssets(db: Tx, invoice: InvoiceRef & { status: string }): Promise<InvoiceFixedAssets> {
  if (INACTIVE_STATUSES.includes(invoice.status)) return { accounts: [], assets: [] };
  const [lines, assetAccounts, assets] = await Promise.all([
    db.purchaseInvoiceItem.findMany({
      where: ownAccountLines(invoice.id),
      select: { itemName: true, account: { select: { id: true, accountNumber: true, name: true } } },
      orderBy: { id: 'asc' },
    }),
    loadAllowedRoleAccounts(db, [PURCHASE_ASSET_LINE_RULE]),
    db.fixedAsset.findMany({
      where: registeredFrom(invoice.id),
      select: { id: true, assetNumber: true, name: true, acquisitionCost: true, status: true, assetAccountId: true },
      orderBy: { assetNumber: 'asc' },
    }),
  ]);
  const accounts = new Map(lines.filter((l) => assetAccounts.has(l.account.id)).map((l) => [l.account.id, l.account]));
  const booked = accounts.size > 0 ? await bookedByAccount(db, invoice, [...accounts.keys()]) : new Map<string, Decimal>();
  return {
    accounts: [...accounts.values()].map((account) => {
      const debited = booked.get(account.id) ?? new Decimal(0);
      const registered = assets.filter((a) => a.assetAccountId === account.id)
        .reduce((sum, a) => sum.plus(a.acquisitionCost.toString()), new Decimal(0));
      return {
        accountId: account.id, accountNumber: account.accountNumber, name: account.name,
        itemNames: lines.filter((l) => l.account.id === account.id).map((l) => l.itemName),
        booked: debited.toNumber(), registered: registered.toNumber(), left: Decimal.max(debited.minus(registered), 0).toNumber(),
      };
    }),
    assets: assets.map(({ assetAccountId: _account, acquisitionCost, ...a }) => ({ ...a, acquisitionCost: acquisitionCost.toNumber() })),
  };
}
