/** What both sources of a sales return share: the account locks, and the goods that go back into stock. */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { lockDocumentSeries } from '../utils/documentNumber';
import { businessDay } from '../utils/periodGuard';
import { postInbound } from './inventory/inventoryLedger';
import { inventoryAccountFor } from './inventory/itemAccount';
import { lockPostingAccounts } from './ledger/postingLocks';
import { cogsAccountFor } from './ledger/systemRoleAccounts';

type Tx = Prisma.TransactionClient;

interface RestockAccounts {
  /** The inventory item's own account (null: the INVENTORY role, services/inventory/itemMasterGuard.ts). */
  itemAccountId: string | null;
  /** Credited for the value that goes back. */
  costAccountId: string | null;
}

/** One restocked return line; `value` is what goes back into the book (2 dp). */
export interface RestockLine extends RestockAccounts {
  returnItemId: string;
  inventoryItemId: string | null;
  warehouseId: string | null;
  itemName: string;
  quantity: number;
  value: Decimal;
}

/**
 * Locks once, in id order, every account the return posts to: its journals and, when goods come back into
 * stock below 0, the settlement journal of the value ledger. A Surat Jalan posts cost and inventory without AR,
 * so rows taken in line order here could wait for it in a circle. The number series come before the accounts
 * (services/inventory/stockLocks.ts): PAY for a Customer credit, SM, and JV for a settlement. Call it before the
 * first row that names an account (services/ledger/postingLocks.ts).
 */
export async function lockReturnAccounts(
  tx: Tx, input: { date: Date; accountIds: readonly string[]; restocked: readonly RestockAccounts[]; givesCredit: boolean; settles: boolean },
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

export interface RestockedValue {
  total: Decimal;
  /** Debits per inventory account, with the names of the goods. */
  inventory: ReadonlyMap<string, { amount: Decimal; names: readonly string[] }>;
  /** Credits per cost account. */
  cost: ReadonlyMap<string, Decimal>;
}

/**
 * An In through the value ledger per line, at the line's value: it blends into the average (E3-R7), and the
 * caller's journal debits the same amounts to inventory (book = GL). Links each return line to its movement.
 */
export async function restockReturnLinesInTx(
  tx: Tx, lines: readonly RestockLine[], doc: { id: string; returnNumber: string; date: Date; fiscalYearId: string; userId: string },
): Promise<RestockedValue> {
  const inventory = new Map<string, { amount: Decimal; names: readonly string[] }>();
  const cost = new Map<string, Decimal>();
  for (const line of lines) {
    const accountId = await inventoryAccountFor(tx, { accountId: line.itemAccountId });
    if (!accountId) throw new BusinessError('Akun Persediaan belum dipetakan di Akun Sistem.');
    const { movement } = await postInbound(tx, {
      movementType: 'In', itemId: line.inventoryItemId!, warehouseId: line.warehouseId!, quantity: line.quantity, value: line.value,
      date: doc.date, fiscalYearId: doc.fiscalYearId, createdById: doc.userId,
      referenceType: 'SalesReturn', referenceId: doc.id, referenceNumber: doc.returnNumber, offsetAccountId: line.costAccountId,
    });
    await tx.salesReturnItem.update({ where: { id: line.returnItemId }, data: { stockMovementId: movement.id } });
    if (line.value.lte(0)) continue;
    const debit = inventory.get(accountId);
    inventory.set(accountId, { amount: line.value.plus(debit?.amount ?? 0), names: [...(debit?.names ?? []), line.itemName] });
    cost.set(line.costAccountId!, line.value.plus(cost.get(line.costAccountId!) ?? 0));
  }
  return { total: lines.reduce((s, l) => s.plus(Decimal.max(l.value, 0)), new Decimal(0)), inventory, cost };
}
