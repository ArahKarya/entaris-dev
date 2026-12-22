import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { updateAccountBalance, recalcPartyOutstanding } from '../utils/accountBalance';
import { assertPartySideLocked } from './ledger/partySides';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { systemAccounts } from './systemAccounts';
import { cogsAccountFor } from './ledger/systemRoleAccounts';
import { inventoryAccountFor } from './inventory/itemMasterGuard';
import { logger } from '../lib/logger';
import { assertDeliveryCoverageInTx, type DeliveryCoverage } from './deliveryOrderBilling';
import { assertPostableAccount, SALES_LINE_RULE } from './ledger/accountGuard';

type Tx = Prisma.TransactionClient;

/** Error code: a line names a service item that does not exist. */
export const SALES_LINE_SERVICE_NOT_FOUND = 'SALES_LINE_SERVICE_NOT_FOUND';

// Mirrors the Zod-parsed body from CreateSalesInvoiceSchema. Kept inline to
// avoid pulling Zod's inferred type into the service signature (the route
// already validated by the time we get here).
export interface SubmitSalesInvoiceInput {
  date: string;
  partyId: string;
  items: Array<{
    itemName: string;
    itemType?: 'product' | 'service';
    inventoryItemId?: string | null;
    warehouseId?: string | null;
    serviceItemId?: string | null;
    accountId?: string | null;
    quantity: number;
    unit?: string | null;
    rate: number;
    discount?: number;
    taxPct?: number;
    pphPct?: number;
    description?: string | null;
    // When set, this line was billed from an existing DO. Skip new stock-out
    // (DO already did it); COGS is the value of the DO line's stock movement.
    deliveryOrderItemId?: string | null;
    // Batch picker: stock-out, sales line and COGS lock to the linked inbound batch's unitCost
    // instead of WAC.
    sourceMovementId?: string | null;
  }>;
  dueDate?: string | null;
  notes?: string | null;
  customerRefNo?: string | null;
  taxPct?: number;
  potongan?: number;
  biayaLain?: number;
  labelPotongan?: string | null;
  labelBiaya?: string | null;
  terms?: string | null;
  allowNegativeStock?: boolean;
}

/**
 * Submit a sales invoice: revenue JE (one CR per revenue account, optional TAX_OUTPUT CR and
 * PPh DR, one AR DR) plus a separate COGS JE. Caller wraps in $transaction; BusinessError maps to 4xx.
 */
export async function submitSalesInvoiceInTx(
  tx: Tx,
  body: SubmitSalesInvoiceInput,
  userId: string,
) {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);

  const party = await tx.party.findUnique({ where: { id: body.partyId } });
  if (!party) throw new BusinessError('Data customer tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Customer sudah tidak aktif.');

  const arAccount = await systemAccounts.getAccount('AR');
  const salesAccount = await systemAccounts.getAccount('SALES');
  const serviceRevenueAccount = await systemAccounts.getAccount('SERVICE_REVENUE');
  const cogsAccount = await cogsAccountFor(tx);

  // Pre-fetch the referenced service items in one query.
  const serviceItemIds = [...new Set(
    body.items.map((i) => i.serviceItemId).filter((id): id is string => !!id),
  )];
  const serviceItemsBatch = serviceItemIds.length
    ? await tx.serviceItem.findMany({ where: { id: { in: serviceItemIds } }, select: { id: true, accountId: true, isActive: true } })
    : [];
  const serviceItemMap = new Map(serviceItemsBatch.map((s) => [s.id, s]));

  const resolvedItems: Array<{
    itemName: string; itemType: string; inventoryItemId: string | null;
    warehouseId: string | null;
    serviceItemId: string | null; quantity: number; unit: string;
    rate: number; discount: number; amount: number; taxPct: number; pphPct: number;
    accountId: string; description: string | null;
    deliveryOrderItemId: string | null;
    sourceMovementId: string | null;  // batch picker
  }> = [];

  for (const [index, item] of body.items.entries()) {
    const itemAmount = new Decimal(item.quantity)
      .mul(new Decimal(item.rate))
      .mul(new Decimal(1).minus(new Decimal(item.discount ?? 0).div(100)))
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      .toNumber();

    // An unknown account or service is refused, never replaced by Penjualan (E4-R11); every line
    // account passes SALES_LINE_RULE below. The service is looked up even when the line also
    // carries an account (the invoice modal sends both), so a missing or deleted (soft-deleted,
    // isActive=false) service is a coded 400.
    let lineAccountId = salesAccount.id;
    if (item.serviceItemId) {
      const svc = serviceItemMap.get(item.serviceItemId);
      if (!svc) throw new BusinessError(`Baris ${index + 1} (${item.itemName}): layanan tidak ditemukan.`, SALES_LINE_SERVICE_NOT_FOUND);
      if (!svc.isActive) throw new BusinessError(`Baris ${index + 1} (${item.itemName}): layanan sudah tidak aktif.`, SALES_LINE_SERVICE_NOT_FOUND);
      lineAccountId = item.accountId || svc.accountId;
    } else if (item.accountId) {
      lineAccountId = item.accountId;
    } else if (item.itemType === 'service') {
      lineAccountId = serviceRevenueAccount.id;
    }

    resolvedItems.push({
      itemName: item.itemName,
      itemType: item.itemType || 'product',
      inventoryItemId: item.inventoryItemId || null,
      warehouseId: item.warehouseId || null,
      serviceItemId: item.serviceItemId || null,
      quantity: item.quantity,
      unit: item.unit || 'pcs',
      rate: item.rate,
      discount: item.discount ?? 0,
      amount: itemAmount,
      taxPct: item.taxPct ?? 0,
      pphPct: item.pphPct ?? 0,
      accountId: lineAccountId,
      description: item.description || null,
      deliveryOrderItemId: item.deliveryOrderItemId || null,
      sourceMovementId: item.sourceMovementId || null,
    });
  }

  // Revenue per account; potongan/biayaLain go to the largest one (SALES when no line amount is
  // positive), chosen here so that account is checked with the lines before anything is written.
  const revenueByAccount = new Map<string, Decimal>();
  for (const ri of resolvedItems) {
    const prev = revenueByAccount.get(ri.accountId) ?? new Decimal(0);
    revenueByAccount.set(ri.accountId, prev.plus(new Decimal(ri.amount)));
  }
  const adjustmentAmount = new Decimal(body.biayaLain ?? 0).minus(new Decimal(body.potongan ?? 0));
  let adjustmentAccountId: string | null = null;
  if (!adjustmentAmount.isZero()) {
    adjustmentAccountId = salesAccount.id;
    let maxAmount = new Decimal(0);
    for (const [accId, amt] of revenueByAccount) {
      if (amt.greaterThan(maxAmount)) { maxAmount = amt; adjustmentAccountId = accId; }
    }
  }

  await assertSalesLineAccountsInTx(tx, resolvedItems, adjustmentAccountId);

  // Goods leave only via Surat Jalan: every line with inventoryItemId must link to a submitted
  // deliveryOrderItemId (no double stock-out). Service / free-account lines need no link.
  const orphanInventoryLines = resolvedItems.filter(
    (it) => it.inventoryItemId && !it.deliveryOrderItemId,
  );
  if (orphanInventoryLines.length > 0) {
    // Ambil nama item supaya pesan errornya jelas — staff tahu line mana.
    const offenders = await tx.inventoryItem.findMany({
      where: { id: { in: orphanInventoryLines.map((l) => l.inventoryItemId!) } },
      select: { id: true, name: true },
    });
    const names = orphanInventoryLines
      .map((l) => offenders.find((o) => o.id === l.inventoryItemId)?.name ?? l.itemName)
      .filter((n, i, arr) => arr.indexOf(n) === i)
      .join(', ');
    throw new BusinessError(
      `Item inventori "${names}" tidak bisa di-invoice langsung. ` +
      `Buat Surat Jalan (Delivery Order) terlebih dahulu. Invoice hanya bisa di-generate dari DO yang sudah submit. ` +
      `Stok keluar lewat DO, bukan invoice.`,
    );
  }

  // Lock every delivery note the lines bill, in id order, before the invoice number and the first
  // account lock: a cancel or edit of one of them holds the same row lock, so the status and
  // invoice link read in the loop below are the committed ones, and a second invoice billing the
  // same note waits here and then sees it billed. The notes are checked here, before any account
  // is locked, so a refusal never waits behind an invoice cancel that holds the AR row.
  // Each note is billed whole (services/deliveryOrderBilling.ts): its lines take their warehouse,
  // unit and loaded cost from the note.
  const billedDoItemIds = resolvedItems.flatMap((it) => (it.deliveryOrderItemId ? [it.deliveryOrderItemId] : []));
  let coverage: DeliveryCoverage = { lines: new Map(), deliveryOrderIds: [] };
  if (billedDoItemIds.length > 0) {
    await tx.$queryRaw`
      SELECT id FROM delivery_orders
      WHERE id IN (SELECT delivery_order_id FROM delivery_order_items WHERE id IN (${Prisma.join(billedDoItemIds)}))
      ORDER BY id FOR UPDATE`;
    coverage = await assertDeliveryCoverageInTx(tx, {
      partyId: body.partyId,
      invoiceDate: parsedDate,
      // resolvedItems[i] is body.items[i]; the unit as sent (resolvedItems defaults it to 'pcs').
      lines: resolvedItems.flatMap((it, i) => (it.deliveryOrderItemId
        ? [{
            deliveryOrderItemId: it.deliveryOrderItemId, inventoryItemId: it.inventoryItemId,
            warehouseId: it.warehouseId, unit: body.items[i].unit || null, quantity: it.quantity,
          }]
        : [])),
    });
  }
  const invoiceLines = resolvedItems.map((it) => {
    const source = it.deliveryOrderItemId ? coverage.lines.get(it.deliveryOrderItemId) : undefined;
    return source
      ? { ...it, warehouseId: source.warehouseId, unit: source.unit, unitCostLoaded: source.unitCostLoaded?.toString() ?? null }
      : it;
  });

  const subtotal = resolvedItems.reduce((sum, item) => sum.plus(new Decimal(item.amount)), new Decimal(0));
  const taxAmount = resolvedItems.reduce(
    (sum, item) => sum.plus(new Decimal(item.amount).mul(new Decimal(item.taxPct).div(100))),
    new Decimal(0),
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const pphAmount = resolvedItems.reduce(
    (sum, item) => sum.plus(new Decimal(item.amount).mul(new Decimal(item.pphPct).div(100))),
    new Decimal(0),
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const grandTotal = subtotal
    .plus(taxAmount)
    .minus(pphAmount)
    .minus(new Decimal(body.potongan ?? 0))
    .plus(new Decimal(body.biayaLain ?? 0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const grandTotalNum = grandTotal.toNumber();
  const invoiceNumber = await generateDocumentNumber(tx, 'SI', parsedDate, fiscalYear.id);

  const invoice = await tx.salesInvoice.create({
    data: {
      invoiceNumber,
      date: parsedDate,
      dueDate: body.dueDate ? new Date(body.dueDate) : null,
      partyId: body.partyId,
      grandTotal: grandTotalNum,
      outstanding: grandTotalNum,
      taxPct: 0,
      potongan: body.potongan ?? 0,
      biayaLain: body.biayaLain ?? 0,
      labelPotongan: body.labelPotongan || null,
      labelBiaya: body.labelBiaya || null,
      terms: body.terms || null,
      customerRefNo: body.customerRefNo || null,
      // Invoice bernilai Rp 0 (sumbangan/sampel/bonus) tidak punya tagihan →
      // langsung Paid supaya tidak menggantung sebagai invoice terbuka.
      // Efek GL tetap: HPP + pengurangan persediaan lewat jurnal COGS.
      status: grandTotalNum === 0 ? 'Paid' : 'Submitted',
      notes: body.notes || null,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: { create: invoiceLines },
    },
    include: { customer: true, items: true },
  });

  // Build multi-account revenue JE; potongan/biayaLain go to the account chosen above so it balances.
  if (adjustmentAccountId) {
    const prev = revenueByAccount.get(adjustmentAccountId) ?? new Decimal(0);
    revenueByAccount.set(adjustmentAccountId, prev.plus(adjustmentAmount));
  }

  const creditJournalItems: Array<{ accountId: string; debit: number; credit: number; description: string }> = [];
  for (const [accId, amt] of revenueByAccount) {
    const creditNum = amt.toDecimalPlaces(2).toNumber();
    if (creditNum === 0) continue;
    const acc = await tx.account.findUnique({ where: { id: accId }, select: { name: true } });
    creditJournalItems.push({
      accountId: accId, debit: 0, credit: creditNum,
      description: `${acc?.name ?? 'Penjualan'}: ${invoice.invoiceNumber}`,
    });
  }
  const taxAmountNum = taxAmount.toNumber();
  if (taxAmountNum > 0) {
    const taxOutputAccount = await systemAccounts.getAccount('TAX_OUTPUT');
    creditJournalItems.push({
      accountId: taxOutputAccount.id, debit: 0, credit: taxAmountNum,
      description: `PPN Keluaran: ${invoice.invoiceNumber}`,
    });
  }

  const debitJournalItems: Array<{ accountId: string; debit: number; credit: number; description: string; partyId?: string }> = [
    { accountId: arAccount.id, partyId: body.partyId, debit: grandTotalNum, credit: 0, description: `Piutang: ${invoice.invoiceNumber}` },
  ];
  const pphAmountNum = pphAmount.toNumber();
  if (pphAmountNum > 0) {
    const pphAccount = await tx.account.findFirst({ where: { accountNumber: '1.5.4' } });
    if (!pphAccount) {
      throw new BusinessError('Akun "1.5.4 PPh 23 Penjualan" tidak ditemukan di bagan akun; PPh penjualan tidak bisa dijurnal.');
    }
    debitJournalItems.push({
      accountId: pphAccount.id, debit: pphAmountNum, credit: 0,
      description: `PPh Penjualan: ${invoice.invoiceNumber}`,
    });
  }

  const jvNumber = `JV-${invoice.invoiceNumber}`;
  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber: jvNumber,
      date: parsedDate,
      narration: `Penjualan: ${invoice.invoiceNumber} - ${invoice.customer.name}`,
      status: 'Submitted',
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: { create: [...debitJournalItems, ...creditJournalItems] },
    },
  });

  const ledgerData = [
    ...debitJournalItems.map((di) => ({
      date: parsedDate, accountId: di.accountId, partyId: di.partyId, debit: di.debit, credit: 0,
      referenceType: 'JournalEntry', referenceId: journalEntry.id,
      description: di.description, fiscalYearId: fiscalYear.id,
    })),
    ...creditJournalItems.map((ci) => ({
      date: parsedDate, accountId: ci.accountId, debit: 0, credit: ci.credit,
      referenceType: 'JournalEntry', referenceId: journalEntry.id,
      description: ci.description, fiscalYearId: fiscalYear.id,
    })),
  ];
  await tx.accountingLedgerEntry.createMany({ data: ledgerData });

  for (const di of debitJournalItems) {
    await updateAccountBalance(tx, di.accountId, di.debit, 0);
  }
  for (const ci of creditJournalItems) {
    await updateAccountBalance(tx, ci.accountId, 0, ci.credit);
  }
  // The type is re-read under the party row lock: a type change committed meanwhile is seen here.
  await assertPartySideLocked(tx, body.partyId, 'RECEIVABLE');
  await recalcPartyOutstanding(tx, body.partyId);

  // COGS: the goods left stock at DO submit, through the value ledger. COGS of a billed DO line is
  // the value its Out movement took out of the book (−value_delta), whether or not the item is
  // still active, so the credit to the item's inventory account equals what left its stock_value.
  // E3-PR10: the note is billed whole, line for line, and each inventory line has the note's
  // active movement (assertDeliveryCoverageInTx above, under the note locks).
  let totalCogs = new Decimal(0);
  const cogsByAccount = new Map<string, { amount: Decimal; names: string[] }>();
  for (const item of invoice.items) {
    const invItemId = item.inventoryItemId;
    if (!invItemId) continue;

    const inventoryItem = await tx.inventoryItem.findUnique({ where: { id: invItemId } });
    if (!inventoryItem) continue;

    // From-DO branch
    const source = item.deliveryOrderItemId ? coverage.lines.get(item.deliveryOrderItemId) : undefined;
    if (source) {
      const cogsAmount = source.cogs;

      totalCogs = totalCogs.plus(cogsAmount);
      const invAcctId = await inventoryAccountFor(tx, inventoryItem);
      if (!invAcctId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');
      const existing = cogsByAccount.get(invAcctId);
      if (existing) {
        existing.amount = existing.amount.plus(cogsAmount);
        existing.names.push(item.itemName);
      } else {
        cogsByAccount.set(invAcctId, { amount: cogsAmount, names: [item.itemName] });
      }

      logger.info(
        { invoiceId: invoice.id, doItemId: item.deliveryOrderItemId, qty: Number(item.quantity), cogs: cogsAmount.toFixed(2) },
        'Sales invoice line billed from existing delivery order',
      );
      continue; // skip the direct-sale path
    }

    // Direct sale is closed; orphan inventory lines are rejected earlier, this throw is defensive.
    throw new BusinessError(
      `Item "${inventoryItem.name}" harus di-kirim via Surat Jalan terlebih dahulu. ` +
      `Direct-sale dari invoice sudah ditutup.`,
    );
  }

  // Mark every billed DO as Invoiced (link back to this invoice), a note of non-inventory lines
  // only too. Only a Submitted note that no invoice bills yet is linked; under the row locks taken
  // above the count always matches, so a mismatch means the lock was bypassed and nothing is posted.
  const linkedDOIds = coverage.deliveryOrderIds;
  if (linkedDOIds.length > 0) {
    const linked = await tx.deliveryOrder.updateMany({
      where: { id: { in: linkedDOIds }, invoiceId: null, status: 'Submitted' },
      data: { invoiceId: invoice.id, invoicedAt: new Date() },
    });
    if (linked.count !== linkedDOIds.length) {
      throw new BusinessError('Surat Jalan sudah dibatalkan atau sudah ada di invoice lain. Muat ulang lalu pilih Surat Jalan yang belum ditagih.');
    }
  }

  const totalCogsNum = totalCogs.toDecimalPlaces(2).toNumber();
  if (totalCogsNum > 0) {
    const cogsJvNumber = `JV-COGS-${invoice.invoiceNumber}`;
    const cogsJournalItems: { accountId: string; debit: number; credit: number; description: string }[] = [
      { accountId: cogsAccount.id, debit: totalCogsNum, credit: 0, description: `HPP: ${invoice.invoiceNumber}` },
    ];
    for (const [acctId, data] of cogsByAccount) {
      if (data.amount.isZero()) continue;
      cogsJournalItems.push({
        accountId: acctId,
        debit: 0, credit: data.amount.toNumber(),
        description: `Persediaan keluar ${data.names.join(', ')}: ${invoice.invoiceNumber}`,
      });
    }

    const cogsJournal = await tx.journalEntry.create({
      data: {
        entryNumber: cogsJvNumber,
        date: parsedDate,
        narration: `HPP Penjualan: ${invoice.invoiceNumber} - ${invoice.customer.name}`,
        status: 'Submitted',
        fiscalYearId: fiscalYear.id,
        createdBy: userId,
        submittedAt: new Date(),
        items: { create: cogsJournalItems },
      },
    });

    await tx.accountingLedgerEntry.createMany({
      data: cogsJournalItems.map((ji) => ({
        date: parsedDate,
        accountId: ji.accountId,
        debit: ji.debit,
        credit: ji.credit,
        referenceType: 'JournalEntry',
        referenceId: cogsJournal.id,
        description: ji.description,
        fiscalYearId: fiscalYear.id,
      })),
    });

    await updateAccountBalance(tx, cogsAccount.id, totalCogsNum, 0);
    for (const [acctId, data] of cogsByAccount) {
      if (data.amount.isZero()) continue;
      await updateAccountBalance(tx, acctId, 0, data.amount.toNumber());
    }
  }

  return invoice;
}

/**
 * Every revenue account the lines credit passes SALES_LINE_RULE (E4-R11), a service item's account
 * included: it was checked when the service was saved, but may have been deactivated or regrouped
 * since. The potongan/biayaLain account is checked too when no line uses it (SALES, when no line
 * amount is positive). Read without a row lock (accounts are locked last, plan step 8 §2.2). The
 * message names the first line that uses the refused account.
 */
async function assertSalesLineAccountsInTx(
  tx: Tx,
  lines: ReadonlyArray<{ accountId: string; itemName: string }>,
  adjustmentAccountId: string | null,
): Promise<void> {
  const checked = new Set<string>();
  const targets = lines.map((line, index) => ({ accountId: line.accountId, label: `Baris ${index + 1} (${line.itemName})` }));
  if (adjustmentAccountId) targets.push({ accountId: adjustmentAccountId, label: 'Potongan/biaya lain' });
  for (const target of targets) {
    if (checked.has(target.accountId)) continue;
    checked.add(target.accountId);
    try {
      await assertPostableAccount(tx, target.accountId, SALES_LINE_RULE);
    } catch (error) {
      if (!(error instanceof BusinessError)) throw error;
      throw new BusinessError(`${target.label}: ${error.message}`, error.code, error.status);
    }
  }
}
