// Checks of the month-end check that the year-close checklist does not have (plan step 13 PR-13.M1). All
// warn: none of them ever blocks closing the year.
import Decimal from 'decimal.js';
import { addDays, businessDayOf } from '../utils/businessDate';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck, type CloseCheckItem } from './fiscalYearCloseTypes';
import { receiptLineAccrual, unbilledRemainder } from './purchaseBilling';
import { qtyAsOfByWarehouse } from './inventory/stockAsOf';
import { stockKey } from './inventory/stockLocks';
import { accountBalancesAsOf, accountMovements } from './ledger/ledgerQueries';
import { STEP12_MONTH_CHECKS } from './step12Checks';
import { systemAccounts } from './systemAccounts';

const LIMIT = CLOSE_CHECK_ITEM_LIMIT;
const dec = (v: { toString(): string }) => new Decimal(v.toString());

/** Own goods received up to the month end with something left to bill now; amount = what is still accrued for it. */
const goodsReceiptsUnbilled: CloseCheck = {
  id: 'stt-unbilled',
  severity: 'warn',
  async run(tx, month) {
    const where = {
      status: 'Submitted' as const, billingStatus: { not: 'Billed' as const }, isCustomerOwned: false, isLegacyBackfill: false, date: { lt: month.lt },
    };
    const [rows, count] = await Promise.all([
      tx.goodsReceipt.findMany({
        where, orderBy: [{ date: 'asc' }, { sttNumber: 'asc' }], take: LIMIT,
        select: {
          id: true, sttNumber: true, date: true, supplier: { select: { name: true } },
          items: { select: { quantity: true, qtyInvoiced: true, qtyReturnedUnbilled: true, lockedUnitCost: true } },
        },
      }),
      tx.goodsReceipt.count({ where }),
    ]);
    const accrued = (lines: (typeof rows)[number]['items']) => lines.reduce((sum, l) => {
      const left = unbilledRemainder({ quantity: dec(l.quantity), qtyInvoiced: dec(l.qtyInvoiced), qtyReturnedUnbilled: dec(l.qtyReturnedUnbilled) });
      return sum.plus(receiptLineAccrual(Decimal.max(left, 0), dec(l.lockedUnitCost)));
    }, new Decimal(0));
    return {
      count,
      items: rows.map((r) => ({
        key: `GoodsReceipt:${r.id}`, kind: 'GoodsReceipt', label: `${r.sttNumber} ${r.supplier.name}`, date: businessDayOf(r.date), amount: accrued(r.items).toFixed(2),
      })),
    };
  },
};

/**
 * Cash accounts with ledger rows up to the month end that are dated after the last Completed
 * reconciliation. An account that did not move since has no statement lines to reconcile. date = the last
 * day a reconciliation covers (absent: never reconciled), amount = the book balance at the month end.
 */
const cashUnreconciled: CloseCheck = {
  id: 'cash-unreconciled',
  severity: 'warn',
  async run(tx, month) {
    const accountIds = await systemAccounts.getCashAccountIds(tx);
    if (accountIds.length === 0) return { count: 0, items: [] };
    const balances = await accountBalancesAsOf(tx, month.endDay, { accountIds });
    const [accounts, completed] = await Promise.all([
      tx.account.findMany({ where: { id: { in: [...balances.keys()] } }, orderBy: { accountNumber: 'asc' }, select: { id: true, accountNumber: true, name: true } }),
      tx.bankReconciliation.groupBy({ by: ['accountId'], where: { accountId: { in: accountIds }, status: 'Completed' }, _max: { statementDate: true } }),
    ]);
    const coveredTo = new Map(completed.flatMap((r) => (r._max.statementDate ? [[r.accountId, businessDayOf(r._max.statementDate)] as const] : [])));
    const items: CloseCheckItem[] = [];
    for (const { id, accountNumber, name } of accounts) {
      const last = coveredTo.get(id);
      if (last !== undefined) {
        if (last >= month.endDay) continue;
        const since = await accountMovements(tx, { start: addDays(last, 1), end: month.endDay }, { accountIds: [id] });
        if (!since.has(id)) continue;
      }
      items.push({
        key: `Account:${id}`, kind: 'Account', label: `${accountNumber} ${name}`, ...(last && { date: last }), amount: balances.get(id)!.balance.toFixed(2),
      });
    }
    return { count: items.length, items };
  },
};

/** Items below zero in a warehouse at the month end, whatever arrived since. */
const negativeStock: CloseCheck = {
  id: 'negative-stock',
  severity: 'warn',
  async run(tx, month) {
    const warehouses = await tx.warehouse.findMany({ select: { id: true, name: true } });
    const quantities = await qtyAsOfByWarehouse(tx, { warehouseIds: warehouses.map((w) => w.id), day: month.endDay });
    const below = [...quantities].filter(([, qty]) => qty.isNegative() && !qty.isZero());
    if (below.length === 0) return { count: 0, items: [] };
    const stocked = await tx.inventoryItem.findMany({ select: { id: true, code: true, name: true, unit: true }, orderBy: { code: 'asc' } });
    const short = new Map(below);
    const items = stocked.flatMap((item) => warehouses.flatMap((w): CloseCheckItem[] => {
      const qty = short.get(stockKey(item.id, w.id));
      return qty ? [{ key: `InventoryStock:${item.id}:${w.id}`, kind: 'InventoryStock', label: `${item.code} ${item.name} (${item.unit}), ${w.name}`, quantity: qty.toFixed(3) }] : [];
    }));
    return { count: items.length, items };
  },
};

export const MONTH_ONLY_CHECKS: readonly CloseCheck[] = [goodsReceiptsUnbilled, cashUnreconciled, negativeStock, ...STEP12_MONTH_CHECKS];
