// Purchase Invoices the v5 upgrade held for the accountant (purchase_upgrade_holds, migrations 20261130100000 and
// 20261130500000): their landed shares or the 2.2.3 amount their journal reversed could not be read back. Until
// e12-purchase-upgrade-holds fills them with an approved choice, nothing that reads those columns may run on the
// Invoice, and the period it falls in cannot be locked or closed.
import type { Prisma } from '@prisma/client';
import { businessDayOf, startOfBusinessDay } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** Error code (409): the Invoice waits for the accountant's decision after the upgrade. */
export const PI_UPGRADE_HOLD = 'PI_UPGRADE_HOLD';
/** Error code (400): a period lock over an Invoice that still waits for that decision. */
export const PI_UPGRADE_UNDECIDED = 'PI_UPGRADE_UNDECIDED';

export const UPGRADE_HOLD_SCRIPT = 'e12-purchase-upgrade-holds';

export type UpgradeHoldSource = 'purchase_line_accounts' | 'purchase_partial_billing';

const WHAT: Readonly<Record<UpgradeHoldSource, string>> = {
  purchase_line_accounts: 'bagian biaya tambahan per barisnya',
  purchase_partial_billing: 'Hutang Belum Ditagih yang dibalik jurnalnya',
};

const ACTIONS = { revise: 'direvisi harganya', cancel: 'dibatalkan', return: 'diretur' } as const;

export interface OpenHold {
  invoiceId: string;
  invoiceNumber: string;
  date: Date;
  source: UpgradeHoldSource;
}

const OPEN = { decidedAt: null, purchaseInvoice: { status: { not: 'Cancelled' as const } } };

async function openHolds(db: Pick<Tx, 'purchaseUpgradeHold'>, where: Prisma.PurchaseUpgradeHoldWhereInput): Promise<OpenHold[]> {
  const rows = await db.purchaseUpgradeHold.findMany({
    where: { ...OPEN, ...where },
    select: { source: true, purchaseInvoice: { select: { id: true, invoiceNumber: true, date: true } } },
    orderBy: [{ purchaseInvoice: { date: 'asc' } }, { purchaseInvoice: { invoiceNumber: 'asc' } }],
  });
  return rows.map((r) => ({ invoiceId: r.purchaseInvoice.id, invoiceNumber: r.purchaseInvoice.invoiceNumber, date: r.purchaseInvoice.date, source: r.source as UpgradeHoldSource }));
}

const heldError = (hold: OpenHold, action: keyof typeof ACTIONS): BusinessError => new BusinessError(
  `Invoice Pembelian ${hold.invoiceNumber} belum bisa ${ACTIONS[action]}: sejak upgrade ke v5, ${WHAT[hold.source]} menunggu keputusan akuntan `
  + `(skrip perbaikan ${UPGRADE_HOLD_SCRIPT}, dengan memo dan persetujuan Super Admin).`,
  PI_UPGRADE_HOLD, 409,
);

/** Refuses an action on an Invoice the upgrade held. */
export async function assertNoUpgradeHold(tx: Tx, invoiceId: string, action: keyof typeof ACTIONS): Promise<void> {
  const [hold] = await openHolds(tx, { purchaseInvoiceId: invoiceId });
  if (hold) throw heldError(hold, action);
}

/** Refuses a return of STT lines billed by an Invoice the upgrade held: what is left on 2.2.3 is not known yet. */
export async function assertNoUpgradeHoldOnReceiptLines(tx: Tx, goodsReceiptItemIds: readonly string[]): Promise<void> {
  if (goodsReceiptItemIds.length === 0) return;
  const [hold] = await openHolds(tx, { purchaseInvoice: { status: { not: 'Cancelled' }, items: { some: { goodsReceiptItemId: { in: [...goodsReceiptItemIds] } } } } });
  if (hold) throw heldError(hold, 'return');
}

/** Held Invoices dated from `gte` up to before `lt`. */
export const openHoldsBetween = (db: Pick<Tx, 'purchaseUpgradeHold'>, range: { gte?: Date; lt: Date }): Promise<OpenHold[]> =>
  openHolds(db, { purchaseInvoice: { status: { not: 'Cancelled' }, date: { ...(range.gte ? { gte: range.gte } : {}), lt: range.lt } } });

const addDay = (day: string): string => {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** Refuses moving the lock from `previous` to `next` over an Invoice that still waits for the accountant. */
export async function assertNoUndecidedHoldInLock(tx: Tx, previous: string | null, next: string): Promise<void> {
  const holds = await openHoldsBetween(tx, { ...(previous ? { gte: startOfBusinessDay(addDay(previous)) } : {}), lt: startOfBusinessDay(addDay(next)) });
  if (holds.length === 0) return;
  const named = holds.slice(0, 5).map((h) => `${h.invoiceNumber} (${businessDayOf(h.date)})`).join(', ');
  throw new BusinessError(
    `Periode belum bisa dikunci: ${holds.length} Invoice Pembelian dari upgrade v5 menunggu keputusan akuntan, ${named}${holds.length > 5 ? ', dan lainnya' : ''}. `
    + `Putuskan lewat skrip perbaikan ${UPGRADE_HOLD_SCRIPT} (memo dan persetujuan Super Admin), lalu kunci lagi.`,
    PI_UPGRADE_UNDECIDED,
  );
}
