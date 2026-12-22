// Dashboard finance figures (E2-R23, PR-9.D1): KPIs, ratios, the profit charts and the top
// Customers / Suppliers. Every balance and every profit figure is read from the active ledger rows
// through services/ledger/ledgerQueries.ts, never from the stored accounts.balance:
// - KPI balances at the end of the period's last day, or of today when the period ends later (a
//   row dated after today is not a balance yet), per system-account ROLE matched by id (cash,
//   receivable, payable, Supplier deposit) and the inventory account set of the inventory-vs-GL
//   check; receivable, payable and Supplier deposit also count the accounts the role held before a
//   remap (roleAccountIds includeFormer, as the aging): a remap moves the balance on its own day, so
//   an earlier day's balance is on the old account. Nothing is floored at 0, a negative balance shows as negative. Payables are the AP role
//   only (tax, Customer deposits and accruals are other liabilities).
// - Ratios from the balance sheet (computeBalanceSheet): current assets and liabilities by the
//   effective report group, equity with the profit to date.
// - Profit figures over every journal in the period, like the P/L report (PR-9.G2): open question #2
//   keeps the close on 3.4 / 3.2, so a close journal touches no revenue or expense account.
// - Top Customers by net revenue (open question #6): DPP = Σ line amount − potongan + biaya lain
//   (the Σ netAmount of salesInvoiceMath.allocateInvoiceAdjustments, without PPN and PPh) of the
//   invoices dated in the period, less the DPP of the sales returns dated in the period (their
//   subtotal = Σ net_amount). An invoice from before per-line PPN (header tax_pct set) whose grand
//   total differs from its lines' booked the difference as revenue; salesReturnPlan folds it into
//   the lines' adjustment, so its returns carry it, and the invoice counts it too (both sides on the
//   value the ledger booked). Top Suppliers by purchase value: the invoice grand total (PPN and PPh
//   are folded into the purchase line value, step 7 decision #17, so there is no separate DPP) as it
//   stood at the period end (less the active price revisions dated after it), plus the revisions dated
//   in the period of the invoices dated before it, less the payable value of the invoice returns
//   dated in the period. Document totals, one SQL GROUP BY.
import { Prisma, type RootType } from '@prisma/client';
import { systemAccounts } from '../systemAccounts';
import { roleAccountIds } from '../ledger/partyRules';
import { accountBalancesAsOf, accountMovements, rangeBounds, type Day, type Movement } from '../ledger/ledgerQueries';
import { inventoryAccountSet } from '../inventory/inventoryGlCheck';
import { businessMonthRange, businessToday, monthKeys } from '../../utils/businessDate';
import { computeBalanceSheet, type BsGroupKey } from './balanceSheet';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);

/** Inclusive business days. */
export interface DashboardDays {
  startDay: Day;
  endDay: Day;
}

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
  accountMovements(db, { start, end }, { accountIds: accounts.map((a) => a.id) });

export interface DashboardMetrics {
  /** Business day the balances are read at: the period's last day, at most today. */
  asOf: Day;
  cashBalance: Decimal;
  accountsReceivable: Decimal;
  accountsPayable: Decimal;
  vendorDeposit: Decimal;
  inventoryValue: Decimal;
  /** Revenue − expense inside the period. */
  netProfit: Decimal;
}

/** KPI balances at the end of `endDay` (at most `today`) and the period's net profit. */
export async function dashboardMetrics(db: Tx, days: DashboardDays, today: Day = businessToday()): Promise<DashboardMetrics> {
  const asOf = days.endDay < today ? days.endDay : today;
  const [cash, ar, ap, vendorDeposit, inventory, pl] = await Promise.all([
    systemAccounts.getAccountIds('CASH'),
    roleAccountIds(db, 'AR', { includeFormer: true }),
    roleAccountIds(db, 'AP', { includeFormer: true }),
    roleAccountIds(db, 'VENDOR_DEPOSIT', { includeFormer: true }),
    inventoryAccountSet(db).then((list) => list.map((a) => a.id)),
    plAccounts(db),
  ]);
  const [balances, movements] = await Promise.all([
    accountBalancesAsOf(db, asOf, { accountIds: [...new Set([...cash, ...ar, ...ap, ...vendorDeposit, ...inventory])] }),
    plMovements(db, pl, days.startDay, days.endDay),
  ]);
  const total = (ids: readonly string[]) => [...new Set(ids)].reduce((s, id) => s.add(balances.get(id)?.balance ?? ZERO), ZERO);
  const profit = profitOf(pl, movements);
  return {
    asOf,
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

/**
 * Revenue and expense per business month of the period (the first and last month clipped to it).
 * One ledger query per month, one after another: a long range ("Seluruh Periode" is ~8 years) then
 * holds one pool connection at a time instead of queueing every other request behind its months.
 */
export async function profitByMonth(db: Tx, days: DashboardDays): Promise<MonthProfit[]> {
  const pl = await plAccounts(db);
  const months: MonthProfit[] = [];
  for (const key of monthKeys(days.startDay, days.endDay)) {
    const month = businessMonthRange(Number(key.slice(0, 4)), Number(key.slice(5, 7)));
    const start = month.firstDay > days.startDay ? month.firstDay : days.startDay;
    const end = month.lastDay < days.endDay ? month.lastDay : days.endDay;
    months.push({ key, ...profitOf(pl, await plMovements(db, pl, start, end)) });
  }
  return months;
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

/** Half-open instants of the period; an impossible day or a reversed range is REPORT_DAY/RANGE_INVALID. */
function periodBounds(days: DashboardDays): { gte: Date; lt: Date } {
  const b = rangeBounds({ start: days.startDay, end: days.endDay });
  return { gte: b.gte!, lt: b.lt! };
}

/**
 * Top Customers by DPP of the period's invoices less the DPP of its sales returns. `drift` is what a
 * pre per-line PPN invoice booked as revenue beyond its lines (salesReturnPlan invoiceAdjustments):
 * grand total − (lines + header PPN − header PPH of the lines + biaya lain − potongan), 0 otherwise.
 */
export function topCustomers(db: Tx, days: DashboardDays): Promise<PartyTotal[]> {
  const b = periodBounds(days);
  return rankParties(db, Prisma.sql`
    SELECT si.party_id,
      l.lines - si.potongan + si.biaya_lain
        + CASE WHEN si.tax_pct <> 0
            THEN si.grand_total - ROUND(l.lines + l.ppn - l.pph + si.biaya_lain - si.potongan, 2)
            ELSE 0 END AS documents,
      0::numeric AS returns
    FROM sales_invoices si
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(it.amount), 0) AS lines,
        ROUND(COALESCE(SUM(it.amount * it.tax_pct / 100), 0), 2) AS ppn,
        ROUND(COALESCE(SUM(it.amount * it.pph_pct / 100), 0), 2) AS pph
      FROM sales_invoice_items it WHERE it.sales_invoice_id = si.id
    ) l
    WHERE si.status::text NOT IN ('Draft', 'Cancelled') AND si.date >= ${b.gte} AND si.date < ${b.lt}
    UNION ALL
    SELECT sr.party_id, 0::numeric, sr.subtotal
    FROM sales_returns sr
    WHERE sr.status NOT IN ('Draft', 'Cancelled') AND sr.date >= ${b.gte} AND sr.date < ${b.lt}`);
}

/** Date of a price revision: its journal's, or when it was recorded if it has none. */
const revisionDate = Prisma.sql`COALESCE((SELECT je.date FROM journal_entries je WHERE je.id = r.journal_entry_id), r.created_at)`;

/**
 * Top Suppliers by the period's purchase invoices at their value on the period end, plus the price
 * revisions dated in the period of earlier invoices, less the payable value of its invoice returns.
 */
export function topVendors(db: Tx, days: DashboardDays): Promise<PartyTotal[]> {
  const b = periodBounds(days);
  return rankParties(db, Prisma.sql`
    SELECT pi.party_id,
      pi.grand_total - COALESCE((
        SELECT SUM(r.total_delta) FROM purchase_invoice_revisions r
        WHERE r.purchase_invoice_id = pi.id AND r.status = 'Active' AND ${revisionDate} >= ${b.lt}
      ), 0) AS documents,
      0::numeric AS returns
    FROM purchase_invoices pi
    WHERE pi.status::text NOT IN ('Draft', 'Cancelled') AND pi.date >= ${b.gte} AND pi.date < ${b.lt}
    UNION ALL
    SELECT pi.party_id, r.total_delta, 0::numeric
    FROM purchase_invoice_revisions r
    JOIN purchase_invoices pi ON pi.id = r.purchase_invoice_id
    WHERE r.status = 'Active' AND pi.status::text NOT IN ('Draft', 'Cancelled') AND pi.date < ${b.gte}
      AND ${revisionDate} >= ${b.gte} AND ${revisionDate} < ${b.lt}
    UNION ALL
    SELECT pr.party_id, 0::numeric,
      COALESCE((SELECT SUM(i.ap_amount) FROM purchase_return_items i WHERE i.purchase_return_id = pr.id), 0)
    FROM purchase_returns pr
    WHERE pr.status::text NOT IN ('Draft', 'Cancelled') AND pr.purchase_invoice_id IS NOT NULL
      AND pr.date >= ${b.gte} AND pr.date < ${b.lt}`);
}
