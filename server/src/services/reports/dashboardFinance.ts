// Dashboard finance figures (E2-R23, PR-9.D1): KPIs, ratios, the profit charts and the top
// Customers / Suppliers. Every balance and every profit figure is read from the active ledger rows
// through services/ledger/ledgerQueries.ts, never from the stored accounts.balance:
// - KPI balances at the end of the period's last day, per system-account ROLE matched by id (cash,
//   receivable, payable, Supplier deposit) and the inventory account set of the inventory-vs-GL
//   check; nothing is floored at 0, a negative balance shows as negative. Payables are the AP role
//   only (tax, Customer deposits and accruals are other liabilities).
// - Ratios from the balance sheet (computeBalanceSheet): current assets and liabilities by the
//   effective report group, equity with the profit to date.
// - Profit figures without close journals, like the P/L and the balance sheet's current-year profit
//   (open question #2: the default 3.4 close touches no P/L account, so this changes nothing today).
// - Top Customers by net revenue (open question #6): DPP = Σ line amount − potongan + biaya lain
//   (the Σ netAmount of salesInvoiceMath.allocateInvoiceAdjustments, without PPN and PPh) of the
//   invoices dated in the period, less the DPP of the sales returns dated in the period (their
//   subtotal = Σ net_amount). Top Suppliers by purchase value: the invoice grand total (PPN and PPh are
//   folded into the purchase line value, step 7 decision #17, so there is no separate DPP) less the
//   payable value of the invoice returns dated in the period. Document totals, one SQL GROUP BY.
import { Prisma, type RootType } from '@prisma/client';
import { systemAccounts } from '../systemAccounts';
import { accountBalancesAsOf, accountMovements, type Day, type LedgerFilter, type Movement } from '../ledger/ledgerQueries';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { businessMonthRange, monthKeys } from '../../utils/businessDate';
import { computeBalanceSheet, type BsGroupKey } from './balanceSheet';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);

/** Inclusive business days. */
export interface DashboardDays {
  startDay: Day;
  endDay: Day;
}

const PL_FILTER: Pick<LedgerFilter, 'excludeSourceTypes'> = { excludeSourceTypes: ['FY_CLOSE'] };

interface PlAccount {
  id: string;
  name: string;
  accountNumber: string;
  rootType: RootType;
}

function plAccounts(db: Tx): Promise<PlAccount[]> {
  return db.account.findMany({
    where: { rootType: { in: ['REVENUE', 'EXPENSE'] } },
    select: { id: true, name: true, accountNumber: true, rootType: true },
  });
}

interface Profit {
  revenue: Decimal;
  expense: Decimal;
}

/** Revenue (credit − debit) and expense (debit − credit) of the movements; signs kept. */
function profitOf(accounts: readonly PlAccount[], rows: ReadonlyMap<string, Movement>): Profit {
  let revenue = ZERO;
  let expense = ZERO;
  for (const a of accounts) {
    const m = rows.get(a.id);
    if (!m) continue;
    if (a.rootType === 'REVENUE') revenue = revenue.add(m.credit.sub(m.debit));
    else expense = expense.add(m.debit.sub(m.credit));
  }
  return { revenue, expense };
}

const plMovements = (db: Tx, accounts: readonly PlAccount[], start: Day, end: Day) =>
  accountMovements(db, { start, end }, { accountIds: accounts.map((a) => a.id), ...PL_FILTER });

export interface DashboardMetrics {
  /** Business day the balances are read at (the period's last day). */
  asOf: Day;
  cashBalance: Decimal;
  accountsReceivable: Decimal;
  accountsPayable: Decimal;
  vendorDeposit: Decimal;
  inventoryValue: Decimal;
  /** Revenue − expense inside the period. */
  netProfit: Decimal;
}

/** KPI balances at the end of `endDay` and the period's net profit. */
export async function dashboardMetrics(db: Tx, days: DashboardDays): Promise<DashboardMetrics> {
  const [cash, ar, ap, vendorDeposit, inventory, pl] = await Promise.all([
    systemAccounts.getAccountIds('CASH'),
    systemAccounts.getAccountIds('AR'),
    systemAccounts.getAccountIds('AP'),
    systemAccounts.getAccountIds('VENDOR_DEPOSIT'),
    inventoryAccountSet(db).then((list) => list.map((a) => a.id)),
    plAccounts(db),
  ]);
  const [balances, movements] = await Promise.all([
    accountBalancesAsOf(db, days.endDay, { accountIds: [...new Set([...cash, ...ar, ...ap, ...vendorDeposit, ...inventory])] }),
    plMovements(db, pl, days.startDay, days.endDay),
  ]);
  const total = (ids: readonly string[]) => [...new Set(ids)].reduce((s, id) => s.add(balances.get(id)?.balance ?? ZERO), ZERO);
  const profit = profitOf(pl, movements);
  return {
    asOf: days.endDay,
    cashBalance: total(cash),
    accountsReceivable: total(ar),
    accountsPayable: total(ap),
    vendorDeposit: total(vendorDeposit),
    inventoryValue: total(inventory),
    netProfit: profit.revenue.sub(profit.expense),
  };
}

export interface MonthProfit extends Profit {
  /** 'YYYY-MM'. */
  key: string;
}

/** Revenue and expense per business month of the period (the first and last month clipped to it). */
export async function profitByMonth(db: Tx, days: DashboardDays): Promise<MonthProfit[]> {
  const pl = await plAccounts(db);
  return Promise.all(monthKeys(days.startDay, days.endDay).map(async (key) => {
    const month = businessMonthRange(Number(key.slice(0, 4)), Number(key.slice(5, 7)));
    const start = month.firstDay > days.startDay ? month.firstDay : days.startDay;
    const end = month.lastDay < days.endDay ? month.lastDay : days.endDay;
    return { key, ...profitOf(pl, await plMovements(db, pl, start, end)) };
  }));
}

export interface ExpenseRow {
  accountId: string;
  accountName: string;
  accountNumber: string;
  /** Debit − credit; negative when the period's credits exceed the debits. */
  amount: Decimal;
}

/** Expense per account in the period, every account with a nonzero net, largest first. */
export async function expenseByAccount(db: Tx, days: DashboardDays): Promise<ExpenseRow[]> {
  const expense = (await plAccounts(db)).filter((a) => a.rootType === 'EXPENSE');
  const movements = await plMovements(db, expense, days.startDay, days.endDay);
  return expense
    .map((a) => {
      const m = movements.get(a.id);
      return { accountId: a.id, accountName: a.name, accountNumber: a.accountNumber, amount: m ? m.debit.sub(m.credit) : ZERO };
    })
    .filter((r) => !r.amount.isZero())
    .sort((a, b) => b.amount.comparedTo(a.amount) || a.accountNumber.localeCompare(b.accountNumber));
}

export interface RatioInput {
  currentAssets: Decimal;
  currentLiabilities: Decimal;
  totalAssets: Decimal;
  totalLiabilities: Decimal;
  totalEquity: Decimal;
}

export interface Ratios {
  currentRatio: Decimal;
  debtToEquity: Decimal;
  debtToAsset: Decimal;
}

/** a / b to 2 decimals; 0 when b is not positive (the legacy response's rule). */
const ratio = (a: Decimal, b: Decimal): Decimal => (b.gt(0) ? a.div(b).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP) : ZERO);

export function ratiosOf(i: RatioInput): Ratios {
  return {
    currentRatio: ratio(i.currentAssets, i.currentLiabilities),
    debtToEquity: ratio(i.totalLiabilities, i.totalEquity),
    debtToAsset: ratio(i.totalLiabilities, i.totalAssets),
  };
}

export interface FinancialRatios extends RatioInput, Ratios {
  asOf: Day;
  /** Accounts with a balance but no current / non-current group; they are outside both current figures. */
  unclassifiedAccounts: number;
}

/** Ratios at the end of business day `day`, from the balance sheet. */
export async function financialRatios(db: Tx, day: Day): Promise<FinancialRatios> {
  const bs = await computeBalanceSheet(db, { day });
  const dec = (n: number) => new Prisma.Decimal(String(n));
  const group = (key: BsGroupKey) => dec(bs.groups.find((g) => g.key === key)?.total ?? 0);
  const input: RatioInput = {
    currentAssets: group('CURRENT_ASSET'),
    currentLiabilities: group('CURRENT_LIABILITY'),
    totalAssets: dec(bs.totalAssets),
    totalLiabilities: dec(bs.totalLiabilities),
    totalEquity: dec(bs.totalEquity),
  };
  return { asOf: day, ...input, ...ratiosOf(input), unclassifiedAccounts: bs.meta.unclassified.length };
}

export interface PartyTotal {
  rank: number;
  partyId: string;
  partyName: string;
  /** Documents less returns: the ranked figure. */
  total: Decimal;
  /** Invoices dated in the period. */
  documents: Decimal;
  /** Returns dated in the period. */
  returns: Decimal;
}

/** Half-open instant range of the period (utils/businessDate.ts reportRange). */
export interface InstantBounds {
  gte: Date;
  lt: Date;
}

export const TOP_PARTIES = 5;

interface PartyRow {
  partyId: string;
  partyName: string;
  documents: unknown;
  returns: unknown;
}

async function rankParties(db: Tx, perDocument: Prisma.Sql): Promise<PartyTotal[]> {
  const rows = await db.$queryRaw<PartyRow[]>`
    SELECT t.party_id AS "partyId", p.name AS "partyName",
      COALESCE(SUM(t.documents), 0) AS documents, COALESCE(SUM(t.returns), 0) AS returns
    FROM (${perDocument}) t
    JOIN parties p ON p.id = t.party_id
    GROUP BY t.party_id, p.name
    ORDER BY COALESCE(SUM(t.documents), 0) - COALESCE(SUM(t.returns), 0) DESC, p.name, t.party_id
    LIMIT ${TOP_PARTIES}`;
  return rows.map((r, i) => {
    const documents = new Prisma.Decimal(String(r.documents));
    const returns = new Prisma.Decimal(String(r.returns));
    return { rank: i + 1, partyId: r.partyId, partyName: r.partyName, total: documents.sub(returns), documents, returns };
  });
}

/** Top Customers by DPP of the period's invoices less the DPP of its sales returns. */
export function topCustomers(db: Tx, b: InstantBounds): Promise<PartyTotal[]> {
  return rankParties(db, Prisma.sql`
    SELECT si.party_id,
      COALESCE((SELECT SUM(it.amount) FROM sales_invoice_items it WHERE it.sales_invoice_id = si.id), 0)
        - si.potongan + si.biaya_lain AS documents,
      0::numeric AS returns
    FROM sales_invoices si
    WHERE si.status::text NOT IN ('Draft', 'Cancelled') AND si.date >= ${b.gte} AND si.date < ${b.lt}
    UNION ALL
    SELECT sr.party_id, 0::numeric, sr.subtotal
    FROM sales_returns sr
    WHERE sr.status NOT IN ('Draft', 'Cancelled') AND sr.date >= ${b.gte} AND sr.date < ${b.lt}`);
}

/** Top Suppliers by the period's invoice totals less the payable value of its invoice returns. */
export function topVendors(db: Tx, b: InstantBounds): Promise<PartyTotal[]> {
  return rankParties(db, Prisma.sql`
    SELECT pi.party_id, pi.grand_total AS documents, 0::numeric AS returns
    FROM purchase_invoices pi
    WHERE pi.status::text NOT IN ('Draft', 'Cancelled') AND pi.date >= ${b.gte} AND pi.date < ${b.lt}
    UNION ALL
    SELECT pr.party_id, 0::numeric,
      COALESCE((SELECT SUM(i.ap_amount) FROM purchase_return_items i WHERE i.purchase_return_id = pr.id), 0)
    FROM purchase_returns pr
    WHERE pr.status::text NOT IN ('Draft', 'Cancelled') AND pr.purchase_invoice_id IS NOT NULL
      AND pr.date >= ${b.gte} AND pr.date < ${b.lt}`);
}
