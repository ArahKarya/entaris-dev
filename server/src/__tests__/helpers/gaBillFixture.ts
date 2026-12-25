/** Vehicle tax and material request bills for the GA bill integration tests, plus the row-lock race helpers. */
import type { PrismaClient } from '@prisma/client';
import type { Tx } from './routeHarness';

export type Kind = 'VEHICLE_TAX' | 'MATERIAL_REQUEST';
export const AMOUNT = 3_000_000;

export const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A vehicle with one unpaid bill of AMOUNT; every code carries `t`. */
export async function createBill(tx: Tx, kind: Kind, year: number, userId: string, t: string): Promise<string> {
  const day = new Date(`${year}-03-10`);
  const category = await tx.gaAssetCategory.create({ data: { code: `IT${year}-C-${t}`, name: 'Kendaraan uji' } });
  const branch = await tx.gaBranch.create({ data: { code: `IT${year}-B-${t}`, name: 'Cabang uji' } });
  const asset = await tx.gaAsset.create({ data: { code: `IT${year}-A-${t}`, name: 'Mobil uji', categoryId: category.id, branchId: branch.id } });
  if (kind === 'VEHICLE_TAX') {
    return (await tx.gaVehicleTax.create({ data: { assetId: asset.id, type: 'PAJAK_KENDARAAN', periodYear: year, amount: AMOUNT, dueDate: day } })).id;
  }
  return (await tx.gaMaterialRequest.create({
    data: {
      code: `IT${year}-MR-${t}`, status: 'APPROVED', assetId: asset.id, requestedById: userId, approvedAt: day,
      items: { create: [{ itemName: 'Filter', quantity: 1, uom: 'pcs', unitPrice: AMOUNT }] },
    },
  })).id;
}

export const readBill = (tx: Tx, kind: Kind, id: string) =>
  kind === 'VEHICLE_TAX'
    ? tx.gaVehicleTax.findUniqueOrThrow({ where: { id }, select: { status: true, journalEntryId: true, purchaseInvoiceId: true } })
    : tx.gaMaterialRequest.findUniqueOrThrow({ where: { id }, select: { status: true, journalEntryId: true, purchaseInvoiceId: true } });

/** Puts a journal and invoice on the bill, or takes them off with null. */
export async function linkBill(tx: Tx, kind: Kind, id: string, journalEntryId: string | null, purchaseInvoiceId: string | null = null) {
  const data = { journalEntryId, purchaseInvoiceId };
  if (kind === 'VEHICLE_TAX') await tx.gaVehicleTax.update({ where: { id }, data });
  else await tx.gaMaterialRequest.update({ where: { id }, data });
}

/** Whether `p` is still waiting after `ms`: the racing writer must be. */
export async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/** Runs `write` in its own transaction and keeps it open until `release`. */
export async function hold(prisma: PrismaClient, write: (tx: Tx) => Promise<unknown>) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let written!: () => void;
  const isWritten = new Promise<void>((r) => { written = r; });
  const done = prisma.$transaction(async (t) => {
    await write(t);
    written();
    await held;
  }, { timeout: 20_000 });
  await Promise.race([isWritten, done]);
  return { release, done };
}
