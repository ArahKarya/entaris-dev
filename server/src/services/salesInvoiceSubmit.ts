import { Prisma, type VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { assertDateOrder } from '../utils/dateOrder';
import { BusinessError } from '../utils/errors';
import { updateAccountBalance, recalcPartyOutstanding } from '../utils/accountBalance';
import { assertPartySideLocked } from './ledger/partySides';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { systemAccounts } from './systemAccounts';
import { businessDay } from '../utils/periodGuard';
import { noteCostAccountIds, postWaitingCostsInTx } from './deliveryCost';
import { syncDeliveryBillingInTx } from './deliveryBillingSync';
import { accrualLockIds } from './accrual/accrualLocks';
import { lockPostingAccounts } from './ledger/postingLocks';
import { refreshDeliveryAccrualInTx } from './revenueAccrual';
import { lockArThenSalesInvoiceInTx } from './salesInvoiceStatus';
import { assertDeliveryCoverageInTx, type DeliveryCoverage } from './deliveryOrderBilling';
import { assertBilledAboveZero } from './deliveryOrderRules';
import { assertPostableAccount, SALES_LINE_RULE } from './ledger/accountGuard';
import { lineAmount, salesDocTotals } from './salesDocTotals';
import { withSalesVat, type VatSource } from './vat/salesLineVat';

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
    // When set, this line bills (part of) a line of an existing DO, which moved the stock and posted its cost.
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
  /** The consignment return note the fee belongs to; reference only. */
  consignmentReturnId?: string | null;
}

/** Revenue account of a line that names none: the one of its service item, else the role of its kind. */
export function ownRevenueAccountId(
  line: { itemType?: 'product' | 'service' }, service: { accountId: string } | undefined, roles: { sales: string; serviceRevenue: string },
): string {
  return service?.accountId ?? (line.itemType === 'service' ? roles.serviceRevenue : roles.sales);
}

/**
 * Submit a sales invoice: revenue JE (one CR per revenue account, optional TAX_OUTPUT CR and
 * PPh DR, one AR DR). The cost was posted by the Surat Jalan (services/deliveryCost.ts); only an old
 * note whose cost still waits has it posted here, on its delivery day. Caller wraps in $transaction; BusinessError maps to 4xx.
 */
export async function submitSalesInvoiceInTx(
  tx: Tx,
  body: SubmitSalesInvoiceInput,
  userId: string,
) {
  const parsedDate = new Date(body.date);
  if (isNaN(parsedDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  assertDateOrder('invoiceDue', body.date, body.dueDate);
  const fiscalYear = await getOpenFiscalYear(tx, parsedDate);

  const party = await tx.party.findUnique({ where: { id: body.partyId } });
  if (!party) throw new BusinessError('Data customer tidak ditemukan.');
  if (!party.isActive) throw new BusinessError('Customer sudah tidak aktif.');

  if (body.consignmentReturnId) await assertConsignmentReturn(tx, body.consignmentReturnId, body.partyId);

  const arAccount = await systemAccounts.getAccount('AR');
  const salesAccount = await systemAccounts.getAccount('SALES');
  const serviceRevenueAccount = await systemAccounts.getAccount('SERVICE_REVENUE');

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
    vatStatus: VatStatus | null;
  }> = [];

  const ratedItems = await ratedInvoiceItems(tx, body);
  for (const [index, item] of ratedItems.entries()) {
    const itemAmount = lineAmount(item.quantity, item.rate, item.discount).toNumber();

    // An unknown account or service is refused, never replaced by Penjualan (E4-R11); every line
    // account passes SALES_LINE_RULE below. The service is looked up even when the line also
    // carries an account (the invoice modal sends both), so a missing or deleted (soft-deleted,
    // isActive=false) service is a coded 400.
    const svc = item.serviceItemId ? serviceItemMap.get(item.serviceItemId) : undefined;
    if (item.serviceItemId) {
      if (!svc) throw new BusinessError(`Baris ${index + 1} (${item.itemName}): layanan tidak ditemukan.`, SALES_LINE_SERVICE_NOT_FOUND);
      if (!svc.isActive) throw new BusinessError(`Baris ${index + 1} (${item.itemName}): layanan sudah tidak aktif.`, SALES_LINE_SERVICE_NOT_FOUND);
    }
    const lineAccountId = item.accountId || ownRevenueAccountId(item, svc, { sales: salesAccount.id, serviceRevenue: serviceRevenueAccount.id });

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
      taxPct: item.taxPct,
      vatStatus: item.vatStatus,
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
      `Item persediaan "${names}" tidak bisa ditagih langsung. ` +
      `Buat Surat Jalan dulu. Invoice hanya bisa dibuat dari Surat Jalan yang sudah diposting. ` +
      `Stok keluar lewat DO, bukan invoice.`,
    );
  }

  // AR first, also for an Invoice without a note (two Invoices of one month would else take AR and the SI
  // series in opposite orders), then every delivery note the lines bill in id order, before the invoice
  // number: the order an invoice cancel takes them in. A cancel or edit of one of the notes, or another
  // invoice of it, holds the same row, so the rest of each line read below is the committed one.
  await lockArThenSalesInvoiceInTx(tx, []);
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
    await assertBilledAboveZero(tx, resolvedItems);
  }
  const invoiceLines = resolvedItems.map((it) => {
    const source = it.deliveryOrderItemId ? coverage.lines.get(it.deliveryOrderItemId) : undefined;
    return source
      ? { ...it, warehouseId: source.warehouseId, unit: source.unit, unitCostLoaded: source.unitCostLoaded?.toString() ?? null }
      : it;
  });

  // The formula every sales document shares; a discount above the subtotal or a negative total is
  // refused with SALES_DOC_TOTAL_NEGATIVE (E4-R12).
  const { taxAmount, pphAmount, grandTotal } = salesDocTotals(resolvedItems, body.potongan, body.biayaLain);
  const grandTotalNum = grandTotal.toNumber();
  const taxAmountNum = taxAmount.toNumber();
  const taxOutputAccount = taxAmountNum > 0 ? await systemAccounts.getAccount('TAX_OUTPUT') : null;
  const pphAmountNum = pphAmount.toNumber();
  const pphAccount = pphAmountNum > 0 ? await tx.account.findFirst({ where: { accountNumber: '1.5.4' } }) : null;
  if (pphAmountNum > 0 && !pphAccount) {
    throw new BusinessError('Akun "1.5.4 PPh 23 Penjualan" tidak ditemukan di bagan akun; PPh penjualan tidak bisa dijurnal.');
  }
  const invoiceNumber = await generateDocumentNumber(tx, 'SI', parsedDate, fiscalYear.id);

  // Before the first row that names an account: its foreign key takes a share lock on the account row.
  const noteIds = coverage.deliveryOrderIds;
  const waiting = await tx.deliveryOrder.count({ where: { id: { in: noteIds }, costPostedBy: null } });
  const costAccountIds = waiting === 0 ? [] : await noteCostAccountIds(tx, 'SALES', await itemsOfNotes(tx, noteIds));
  await lockPostingAccounts(tx, {
    accountIds: [
      arAccount.id, ...resolvedItems.map((l) => l.accountId), ...revenueByAccount.keys(), ...(adjustmentAccountId ? [adjustmentAccountId] : []),
      ...(taxOutputAccount ? [taxOutputAccount.id] : []), ...(pphAccount ? [pphAccount.id] : []), ...costAccountIds,
      ...await accrualLockIds(tx, noteIds, businessDay(parsedDate)),
    ],
  });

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
      consignmentReturnId: body.consignmentReturnId || null,
      // Invoice bernilai Rp 0 tidak punya tagihan → langsung Paid supaya tidak
      // menggantung sebagai invoice terbuka.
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
  if (taxOutputAccount) {
    creditJournalItems.push({
      accountId: taxOutputAccount.id, debit: 0, credit: taxAmountNum,
      description: `PPN Keluaran: ${invoice.invoiceNumber}`,
    });
  }

  const debitJournalItems: Array<{ accountId: string; debit: number; credit: number; description: string; partyId?: string }> = [
    { accountId: arAccount.id, partyId: body.partyId, debit: grandTotalNum, credit: 0, description: `Piutang: ${invoice.invoiceNumber}` },
  ];
  if (pphAccount) {
    debitJournalItems.push({
      accountId: pphAccount.id, debit: pphAmountNum, credit: 0,
      description: `PPh Penjualan: ${invoice.invoiceNumber}`,
    });
  }

  await postWaitingCostsInTx(tx, noteIds, userId);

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

  await syncDeliveryBillingInTx(tx, noteIds);
  await refreshDeliveryAccrualInTx(tx, noteIds, { fromDay: businessDay(parsedDate), byPerson: true, actorId: userId });

  return invoice;
}

/**
 * What each billed line brings along: the rate of its Sales Order line, else the one typed on the Surat Jalan, and
 * the day of delivery. An order rate of 0 is no answer, as in the accrual (deliveryLinePricing.ts).
 */
async function noteVatSources(tx: Tx, items: SubmitSalesInvoiceInput['items']): Promise<VatSource[]> {
  const ids = items.flatMap((i) => i.deliveryOrderItemId || []);
  const lines = ids.length === 0 ? [] : await tx.deliveryOrderItem.findMany({
    where: { id: { in: ids } },
    select: { id: true, priceTaxPct: true, vatStatus: true, deliveryOrder: { select: { date: true } }, salesOrderItem: { select: { taxPct: true, vatStatus: true, salesOrder: { select: { taxPct: true, date: true } } } } },
  });
  const sourceOf = new Map(lines.map(({ id, salesOrderItem: ordered, priceTaxPct, vatStatus, deliveryOrder: { date } }): [string, VatSource] => [
    id, ordered ? { pct: ordered.taxPct, status: ordered.vatStatus, headerPct: Number(ordered.salesOrder.taxPct) || null, agreedOn: ordered.salesOrder.date, date } : { pct: priceTaxPct, status: vatStatus, date },
  ]));
  return items.map((i) => sourceOf.get(i.deliveryOrderItemId ?? '') ?? { pct: null, status: null });
}

/** The Invoice lines with the VAT rate they post with; also for what a person approves before the posting. */
export async function ratedInvoiceItems(tx: Tx, { date, partyId, items }: Pick<SubmitSalesInvoiceInput, 'date' | 'partyId' | 'items'>) {
  return withSalesVat(tx, { date: new Date(date), partyId }, items, await noteVatSources(tx, items));
}

/** Error code: the Invoice names a Surat Jalan that is not a consignment return of its Customer. */
export const SI_CONSIGNMENT_RETURN_INVALID = 'SI_CONSIGNMENT_RETURN_INVALID';

async function assertConsignmentReturn(tx: Tx, noteId: string, partyId: string): Promise<void> {
  const note = await tx.deliveryOrder.findUnique({ where: { id: noteId }, select: { noteType: true, partyId: true, status: true } });
  if (note?.noteType === 'CONSIGNMENT_RETURN' && note.partyId === partyId && note.status !== 'Cancelled') return;
  throw new BusinessError('Surat Jalan titipan yang dipilih bukan pengembalian titipan aktif milik Customer ini.', SI_CONSIGNMENT_RETURN_INVALID);
}

async function itemsOfNotes(tx: Tx, noteIds: readonly string[]): Promise<string[]> {
  const lines = await tx.deliveryOrderItem.findMany({ where: { deliveryOrderId: { in: [...noteIds] } }, select: { inventoryItemId: true } });
  return lines.flatMap((l) => l.inventoryItemId ?? []);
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
