import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { updateAccountBalance, recalcPartyOutstanding } from '../utils/accountBalance';
import { generateDocumentNumber, lockDocumentSeries } from '../utils/documentNumber';
import { businessDay } from '../utils/periodGuard';
import { systemAccounts } from './systemAccounts';
import { lockPostingAccounts } from './ledger/postingLocks';
import { cogsAccountFor, salesReturnAccount } from './ledger/systemRoleAccounts';
import { logger } from '../lib/logger';
import { setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { lockInventoryRows } from './inventory/stockLocks';
import { createDepositCreditInTx } from './depositCredit';
import { postInbound } from './inventory/inventoryLedger';
import { inventoryAccountFor } from './inventory/itemAccount';
import { planSalesReturnInTx, type SalesReturnPlanLine, type SubmitSalesReturnInput } from './salesReturnPlan';

export { SALES_RETURN_DUPLICATE_LINE, type SubmitSalesReturnInput } from './salesReturnPlan';

type Tx = Prisma.TransactionClient;

/**
 * Value of a return queued for approval: the total the submit would post now (planSalesReturnInTx,
 * the preview's numbers), so the approver sees the posted amount. A return the submit would refuse
 * is refused here too.
 */
export async function estimateSalesReturnAmount(
  tx: Prisma.TransactionClient,
  body: SubmitSalesReturnInput,
): Promise<number> {
  return (await planSalesReturnInTx(tx, body, { lock: false })).totalReturn.toNumber();
}

/** The PPh 23 account the invoice debits (services/salesInvoiceSubmit.ts), found the same way. */
async function pphAccountId(tx: Tx): Promise<string> {
  const account = await tx.account.findFirst({ where: { accountNumber: '1.5.4' } });
  if (!account) {
    throw new BusinessError('Akun "1.5.4 PPh 23 Penjualan" tidak ditemukan di bagan akun; PPh penjualan tidak bisa dijurnal.');
  }
  return account.id;
}

/**
 * Locks once, in id order, every account the return posts to: its two journals and, when goods come back into
 * stock below 0, the settlement journal of the value ledger. A Surat Jalan posts cost and inventory without AR,
 * so rows taken in line order here could wait for it in a circle. The number series come before the accounts
 * (services/inventory/stockLocks.ts): PAY for a Customer credit, SM, and JV for a settlement. Call it before the
 * first row that names an account (services/ledger/postingLocks.ts).
 */
async function lockReturnAccounts(
  tx: Tx, input: { date: Date; accountIds: readonly string[]; restocked: readonly SalesReturnPlanLine[]; givesCredit: boolean; settles: boolean },
): Promise<void> {
  if (input.givesCredit) await lockDocumentSeries(tx, 'PAY', input.date);
  if (input.restocked.length > 0) await lockDocumentSeries(tx, 'SM', input.date);
  const inventory = await Promise.all(input.restocked.map((r) => inventoryAccountFor(tx, { accountId: r.itemAccountId })));
  await lockPostingAccounts(tx, {
    seriesDay: input.settles ? businessDay(input.date) : undefined,
    accountIds: [
      ...input.accountIds, ...inventory.flatMap((id) => id ?? []), ...input.restocked.flatMap((r) => r.costAccountId ?? []),
      ...(input.settles ? [(await cogsAccountFor(tx)).id] : []),
    ],
  });
}

/**
 * Submit a sales return (credit note) against one sales invoice, with the values of
 * planSalesReturnInTx (services/salesReturnPlan.ts, E4-R5/E4-R6).
 *
 * Posts, inside the caller's $transaction:
 *   - main JE (JV-RN-...): DR Retur Penjualan (DPP neto: amount less the potongan share plus the
 *     biaya lain share) + DR PPN Keluaran (the invoice PPN share) / CR Piutang (the part that lowers
 *     the outstanding) + CR 1.5.4 PPh 23 (the invoice PPh share, mirrored) + CR Uang Muka Pelanggan
 *     (the rest, never more than the money received on the invoice)
 *   - for restock lines: an In through the value ledger (referenceType 'SalesReturn'), which
 *     blends into the average (E3-R7), and a COGS-reversal JE (JV-COGS-RN-...): DR Persediaan /
 *     CR the account the note's cost was debited to (HPP, or 3.2 for a note of a closed year) of the
 *     same value (returnLineValue)
 *   - a CustomerDeposit Payment row for the credit portion (no own JE — the
 *     liability is already CR'd by the main JE)
 */
export async function submitSalesReturnInTx(
  tx: Tx,
  body: SubmitSalesReturnInput,
  userId: string,
) {
  // AR row and invoice locked inside the plan, before its reads (stockLocks.ts step 1).
  const plan = await planSalesReturnInTx(tx, body, { lock: true });
  const { date: parsedDate, invoice, lines: resolved } = plan;
  const fiscalYear = { id: plan.fiscalYearId };
  if (plan.residual.gt(0)) {
    logger.warn(
      { invoice: invoice.invoiceNumber, residual: plan.residual.toFixed(2) },
      'Sales return leaves invoice potongan/PPh untaken (earlier returns posted before E4-R5 took none)',
    );
  }

  // System / contra accounts.
  const arAccount = await systemAccounts.getAccount('AR');
  const customerDepositAccount = await systemAccounts.getAccount('CUSTOMER_DEPOSIT');
  const returAccount = await salesReturnAccount(tx);

  const subtotal = plan.subtotal;
  const taxAmount = plan.taxAmount;
  const totalReturnNum = plan.totalReturn.toNumber();
  const arReduce = plan.arReduce;
  const arReduceNum = arReduce.toNumber();
  const creditPortion = plan.credit;
  const creditPortionNum = creditPortion.toNumber();
  const pphAmountNum = plan.pphAmount.toNumber();
  const pphAccount = pphAmountNum > 0 ? await pphAccountId(tx) : null;

  // Lock the restocked items (and their rows at the return warehouses) before the RN number and
  // the journal's account locks (lock order in services/inventory/stockLocks.ts).
  const restocked = resolved.filter((r) => r.restock && r.inventoryItemId);
  const { items: lockedItems } = await lockInventoryRows(tx, {
    itemIds: restocked.map((r) => r.inventoryItemId!),
    pairs: restocked.flatMap((r) => (r.warehouseId ? [{ itemId: r.inventoryItemId!, warehouseId: r.warehouseId }] : [])),
  });

  const returnNumber = await generateDocumentNumber(tx, 'RN', parsedDate, fiscalYear.id);
  // Main reversal JE (JV-RN-...)
  const jeItems: Array<{ accountId: string; debit: number; credit: number; description: string; partyId?: string }> = [
    { accountId: returAccount.id, debit: subtotal.toNumber(), credit: 0, description: `Retur Penjualan: ${returnNumber}` },
  ];
  const taxAmountNum = taxAmount.toNumber();
  if (taxAmountNum > 0) {
    const taxOutputAccount = await systemAccounts.getAccount('TAX_OUTPUT');
    jeItems.push({ accountId: taxOutputAccount.id, debit: taxAmountNum, credit: 0, description: `PPN Keluaran (retur): ${returnNumber}` });
  }
  if (arReduceNum > 0) {
    jeItems.push({ accountId: arAccount.id, partyId: invoice.partyId, debit: 0, credit: arReduceNum, description: `Pengurang Piutang (retur): ${returnNumber}` });
  }
  if (pphAccount) {
    jeItems.push({ accountId: pphAccount, debit: 0, credit: pphAmountNum, description: `PPh Penjualan (retur): ${returnNumber}` });
  }
  if (creditPortionNum > 0) {
    jeItems.push({ accountId: customerDepositAccount.id, partyId: invoice.partyId, debit: 0, credit: creditPortionNum, description: `Kredit pelanggan dari retur: ${returnNumber}` });
  }

  await lockReturnAccounts(tx, {
    date: parsedDate, restocked, givesCredit: creditPortionNum > 0,
    accountIds: [...jeItems.map((j) => j.accountId), ...resolved.map((r) => r.accountId)],
    settles: [...lockedItems.values()].some((item) => item.currentStock.lt(0)),
  });

  const salesReturn = await tx.salesReturn.create({
    data: {
      returnNumber,
      date: parsedDate,
      partyId: invoice.partyId,
      salesInvoiceId: invoice.id,
      status: 'Submitted',
      subtotal: subtotal.toNumber(),
      taxAmount: taxAmount.toNumber(),
      pphAmount: pphAmountNum,
      totalReturn: totalReturnNum,
      arReducedAmount: arReduceNum,
      creditCreatedAmount: creditPortionNum,
      reason: body.reason || null,
      notes: body.notes || null,
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: {
        create: resolved.map((r) => ({
          salesInvoiceItemId: r.salesInvoiceItemId,
          inventoryItemId: r.inventoryItemId,
          warehouseId: r.warehouseId,
          accountId: r.accountId,
          itemName: r.itemName,
          quantity: r.quantity,
          unit: r.unit,
          rate: r.rate,
          discount: r.discount,
          amount: r.amount.toNumber(),
          taxPct: r.taxPct,
          adjustmentShare: r.adjustmentShare.toNumber(),
          netAmount: r.netAmount.toNumber(),
          taxAmount: r.taxAmount.toNumber(),
          pphAmount: r.pphAmount.toNumber(),
          restock: r.restock,
          unitCostLoaded: r.unitCostLoaded,
        })),
      },
    },
    include: { customer: true, items: true },
  });

  const jvNumber = `JV-${returnNumber}`;
  const journalEntry = await tx.journalEntry.create({
    data: {
      entryNumber: jvNumber,
      date: parsedDate,
      narration: `Retur Penjualan: ${returnNumber} - ${invoice.customerName}`,
      status: 'Submitted',
      fiscalYearId: fiscalYear.id,
      createdBy: userId,
      submittedAt: new Date(),
      items: { create: jeItems.map((j) => ({ accountId: j.accountId, partyId: j.partyId, debit: j.debit, credit: j.credit, description: j.description })) },
    },
  });
  await tx.accountingLedgerEntry.createMany({
    data: jeItems.map((j) => ({
      date: parsedDate, accountId: j.accountId, partyId: j.partyId, debit: j.debit, credit: j.credit,
      referenceType: 'JournalEntry', referenceId: journalEntry.id, description: j.description, fiscalYearId: fiscalYear.id,
    })),
  });

  // Reduce invoice outstanding by the AR portion; a full return leaves the invoice Paid.
  if (arReduceNum > 0) {
    await setSalesInvoiceOutstandingInTx(tx, invoice.id, { delta: arReduce.neg() });
  }
  await recalcPartyOutstanding(tx, invoice.partyId);

  // Credit portion → Customer credit (services/depositCredit.ts): a CustomerDeposit Payment without
  // a journal of its own (the liability is already CR'd above) that raises the cached deposit
  // balance, so the invoice UI offers 'Gunakan Uang Muka' for it. The return row owns it.
  if (creditPortionNum > 0) {
    const paymentNumber = await generateDocumentNumber(tx, 'PAY', parsedDate, fiscalYear.id);
    const credit = await createDepositCreditInTx(tx, {
      side: 'CUSTOMER', source: { kind: 'SalesReturn' }, partyId: invoice.partyId, amount: creditPortion,
      date: parsedDate, fiscalYearId: fiscalYear.id, referenceNo: returnNumber,
      notes: `Kredit dari Retur Penjualan ${returnNumber} (invoice ${invoice.invoiceNumber})`,
      userId, paymentNumber,
    });
    await tx.salesReturn.update({ where: { id: salesReturn.id }, data: { customerDepositId: credit.id } });
  }

  // Stock-in + COGS reversal for restock lines
  const createdReturnItems = await tx.salesReturnItem.findMany({ where: { salesReturnId: salesReturn.id } });
  const returnItemByInvLine = new Map(createdReturnItems.map((ri) => [ri.salesInvoiceItemId, ri]));

  let totalCogsReversal = new Decimal(0);
  const cogsCreditByAccount = new Map<string, { amount: Decimal; names: string[] }>();
  const costByAccount = new Map<string, Decimal>();

  for (const r of resolved) {
    if (!r.restock || !r.inventoryItemId) continue;
    const ri = returnItemByInvLine.get(r.salesInvoiceItemId);
    const acctId = await inventoryAccountFor(tx, { accountId: r.itemAccountId });
    if (!acctId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');

    // In through the value ledger at the line's value: it blends into the average (E3-R7), and the
    // COGS reversal below debits the same amount to the item's inventory account (book = GL).
    const { movement } = await postInbound(tx, {
      movementType: 'In',
      itemId: r.inventoryItemId,
      warehouseId: r.warehouseId!,
      quantity: r.quantity,
      value: r.value,
      date: parsedDate,
      fiscalYearId: fiscalYear.id,
      createdById: userId,
      referenceType: 'SalesReturn',
      referenceId: salesReturn.id,
      referenceNumber: returnNumber,
      offsetAccountId: r.costAccountId,
    });
    if (ri) {
      await tx.salesReturnItem.update({ where: { id: ri.id }, data: { stockMovementId: movement.id } });
    }

    if (r.value.gt(0)) {
      totalCogsReversal = totalCogsReversal.plus(r.value);
      costByAccount.set(r.costAccountId!, (costByAccount.get(r.costAccountId!) ?? new Decimal(0)).plus(r.value));
      const ex = cogsCreditByAccount.get(acctId);
      if (ex) { ex.amount = ex.amount.plus(r.value); ex.names.push(r.itemName); }
      else cogsCreditByAccount.set(acctId, { amount: r.value, names: [r.itemName] });
    }
  }

  for (const j of jeItems) {
    await updateAccountBalance(tx, j.accountId, j.debit, j.credit);
  }

  // Cost reversal JE: DR Persediaan / CR the account the cost was debited to
  const totalCogsNum = totalCogsReversal.toDecimalPlaces(2).toNumber();
  if (totalCogsNum > 0) {
    const cogsJv = `JV-COGS-${returnNumber}`;
    const cogsItems: Array<{ accountId: string; debit: number; credit: number; description: string }> = [];
    for (const [acctId, data] of cogsCreditByAccount) {
      cogsItems.push({ accountId: acctId, debit: data.amount.toNumber(), credit: 0, description: `Persediaan masuk (retur) ${data.names.join(', ')}: ${returnNumber}` });
    }
    for (const [accountId, amount] of costByAccount) {
      cogsItems.push({ accountId, debit: 0, credit: amount.toNumber(), description: `Balik HPP (retur): ${returnNumber}` });
    }

    const cogsJournal = await tx.journalEntry.create({
      data: {
        entryNumber: cogsJv,
        date: parsedDate,
        narration: `Balik HPP Retur Penjualan: ${returnNumber} - ${invoice.customerName}`,
        status: 'Submitted',
        fiscalYearId: fiscalYear.id,
        createdBy: userId,
        submittedAt: new Date(),
        items: { create: cogsItems },
      },
    });
    await tx.accountingLedgerEntry.createMany({
      data: cogsItems.map((ji) => ({
        date: parsedDate, accountId: ji.accountId, debit: ji.debit, credit: ji.credit,
        referenceType: 'JournalEntry', referenceId: cogsJournal.id, description: ji.description, fiscalYearId: fiscalYear.id,
      })),
    });
    for (const ji of cogsItems) {
      await updateAccountBalance(tx, ji.accountId, ji.debit, ji.credit);
    }
  }

  logger.info(
    { returnId: salesReturn.id, returnNumber, invoice: invoice.invoiceNumber, totalReturn: totalReturnNum, arReduce: arReduceNum, credit: creditPortionNum, cogsReversal: totalCogsNum },
    'Sales return submitted',
  );

  return tx.salesReturn.findUnique({
    where: { id: salesReturn.id },
    include: { customer: true, items: true, salesInvoice: { select: { invoiceNumber: true } } },
  });
}
