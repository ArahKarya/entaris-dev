// Reports agree (PR-9.X1, PRD successMetrics #5, plan step 9 §1 rule 13): the figures the financial
// reports show as of a business day, compared where they must be equal. The health check runs it
// for today (routes/health/reportChecks.ts); the test helper assertReportsAgree makes the same
// comparisons through the report routes. Everything is read through the services the report routes
// use, so a difference here is a difference the user would see between two reports:
//   - balance sheet: total assets = total liabilities + total equity (computeBalanceSheet);
//   - profit and loss from the start of the fiscal year holding the day (the balance sheet's
//     currentProfitFrom) = the balance sheet's current-year profit (Laba Tahun Berjalan). The profit
//     and loss report counts every journal on the revenue and expense accounts; the balance sheet
//     leaves close journals out, so they differ when a close journal touches a revenue or expense
//     account (open question #2 keeps 3.4 as the clearing account, so a sound close never does);
//   - cash flow over the same range: opening cash + net change = closing cash (difference 0), and
//     the closing cash = the balance-sheet rows of the accounts mapped to CASH;
//   - aging per side: documents + opening + manual adjustment = the GL of the side's accounts (AR or
//     AP, the accounts the role held before a remap included). The aging's per-party difference row
//     absorbs what the documents cannot rebuild (open question #5); here it is reported;
//   - the aging's own self-check (plan §2.3): each document's outstanding rebuilt at the end of the
//     data (every dated settlement counted, a payment dated after today included) equals its stored
//     outstanding, which catches a writer of `outstanding` that bypasses the helpers.
// Money stays Decimal; balance-sheet numbers are taken back to cents.
import { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { systemAccounts } from '../systemAccounts';
import { accountBalancesAsOf, accountMovements, type Day } from '../ledger/ledgerQueries';
import { roleAccountIds } from '../ledger/partyRules';
import { computeBalanceSheet, type BsNode } from './balanceSheet';
import { computeCashFlow } from './cashFlow';
import {
  agingAsOf, payableDocumentsAsOf, receivableDocumentsAsOf, type AgingDocument, type AgingPartyRow, type AgingScope, type AgingSide,
} from './agingAsOf';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;

const ZERO = new Prisma.Decimal(0);
const cents = (v: Prisma.Decimal.Value): Decimal => new Prisma.Decimal(v).toDecimalPlaces(2);

export const AGING_SIDES: readonly AgingSide[] = ['RECEIVABLE', 'PAYABLE'];

/** Which two figures a comparison sets side by side. */
export type ReportComparisonKey = 'balanceSheet' | 'profitLoss' | 'cashFlow' | 'cashFlowClosing';

/** `value` and `counterpart` must be equal; `difference` = value − counterpart. */
export interface ReportComparison {
  key: ReportComparisonKey;
  /** total assets; P/L net profit; opening cash + net change; cash-flow closing cash. */
  value: Decimal;
  /** total liabilities + equity; current-year profit; closing cash; balance-sheet cash. */
  counterpart: Decimal;
  difference: Decimal;
}

function comparison(key: ReportComparisonKey, value: Prisma.Decimal.Value, counterpart: Prisma.Decimal.Value): ReportComparison {
  const v = cents(value);
  const c = cents(counterpart);
  return { key, value: v, counterpart: c, difference: v.sub(c) };
}

/** Sum of the balance-sheet rows without children that stand for one of `ids` (a group's own postings are its 'groupDirect' row). */
function sumRowsOf(nodes: readonly BsNode[], ids: ReadonlySet<string>): Decimal {
  return nodes.reduce((s, n) => s.add(n.children.length > 0
    ? sumRowsOf(n.children, ids)
    : (n.accountId && ids.has(n.accountId) ? n.balance : 0)), ZERO);
}

function findNode(nodes: readonly BsNode[], id: string): BsNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const inner = findNode(n.children, id);
    if (inner) return inner;
  }
  return null;
}

interface PlAccount { id: string; parentId: string | null; rootType: string }

/**
 * Where GET /reports/profit-loss puts an account's profit (credit − debit): the report walks each
 * revenue and expense root down its children, signs a row by its own root type and adds it to the
 * total of the root above it. So the profit counts once under a root of its own type, negated under a
 * root of the other type (a revenue account under an expense group lowers the net profit), and not at
 * all when an ancestor is not a revenue or expense account (the report never reaches it). Mirrors the
 * route's hierarchy until the profit and loss moves into a service (PR-9.G2).
 */
function reportFactor(account: PlAccount, byId: ReadonlyMap<string, PlAccount>): 1 | -1 | 0 {
  let node = account;
  for (let depth = 0; node.parentId; depth++) {
    const parent = byId.get(node.parentId);
    if (!parent || depth > byId.size) return 0;
    node = parent;
  }
  return node.rootType === account.rootType ? 1 : -1;
}

/**
 * The profit and loss report's net profit over the inclusive business days start..end, every journal
 * counted, each account placed as the report places it (reportFactor).
 */
async function profitLossNet(db: Tx, range: { start: Day; end: Day }): Promise<Decimal> {
  const pl = await db.account.findMany({
    where: { rootType: { in: ['REVENUE', 'EXPENSE'] } }, select: { id: true, parentId: true, rootType: true },
  });
  const byId = new Map(pl.map((a) => [a.id, a]));
  const moves = await accountMovements(db, range, { accountIds: pl.map((a) => a.id) });
  return [...moves.entries()].reduce((s, [id, m]) => {
    const account = byId.get(id);
    return account ? s.add(m.credit.sub(m.debit).mul(reportFactor(account, byId))) : s;
  }, ZERO);
}

/** The four GL comparisons of the balance sheet, profit and loss and cash flow at the end of `day`. */
export async function compareReports(db: Tx, day: Day): Promise<ReportComparison[]> {
  const bs = await computeBalanceSheet(db, { day });
  const range = { start: bs.meta.currentProfitFrom, end: day };
  const pl = await profitLossNet(db, range);
  const cf = await computeCashFlow(db, range);
  const cashIds = new Set(await systemAccounts.getCashAccountIds(db));
  const current = findNode(bs.equity, 'current-profit');
  return [
    comparison('balanceSheet', bs.totalAssets, cents(bs.totalLiabilities).add(cents(bs.totalEquity))),
    comparison('profitLoss', pl, current?.balance ?? 0),
    comparison('cashFlow', cents(cf.openingCash).add(cents(cf.netChange)), cf.closingCash),
    comparison('cashFlowClosing', cf.closingCash, sumRowsOf([...bs.assets, ...bs.liabilities, ...bs.equity], cashIds)),
  ];
}

/** One side of the aging against the GL of its accounts. */
export interface AgingGlComparison {
  side: AgingSide;
  /** Documents + opening + manual adjustment of every row. */
  rebuilt: Decimal;
  /** The balance of the side's accounts (AR or AP, former role accounts included). */
  gl: Decimal;
  /** gl − rebuilt: the sum of the difference rows. */
  difference: Decimal;
  /** Rows with a difference, the row without a party included (partyId null). */
  parties: AgingPartyRow[];
}

export async function compareAgingToGl(db: Tx, day: Day): Promise<AgingGlComparison[]> {
  const sides: AgingGlComparison[] = [];
  for (const side of AGING_SIDES) {
    const aging = await agingAsOf(db, side, day);
    const ids = await roleAccountIds(db, side === 'RECEIVABLE' ? 'AR' : 'AP', { includeFormer: true });
    const balances = await accountBalancesAsOf(db, day, { accountIds: ids });
    const gl = [...balances.values()].reduce((s, b) => s.add(b.balance), ZERO);
    const rebuilt = aging.totals.documents.add(aging.totals.opening).add(aging.totals.adjustments);
    sides.push({ side, rebuilt, gl, difference: gl.sub(rebuilt), parties: aging.parties.filter((p) => !p.difference.isZero()) });
  }
  return sides;
}

/** A document whose outstanding rebuilt as of the day differs from the stored one. */
export interface StoredOutstandingDiff {
  side: AgingSide;
  document: AgingDocument;
  /** stored − rebuilt. */
  difference: Decimal;
}

/**
 * The last business day anything the documents rebuild from is dated, and at least `floor`: invoice,
 * return, receivable adjustment and deposit application dates, payment allocation dates and price
 * revision journal dates. Stored `outstanding` holds every settlement whatever its date (a payment may
 * be dated after today), so the rebuild only equals it as of this day.
 */
export async function latestSettlementDay(db: Tx, floor: Day): Promise<Day> {
  const [row] = await db.$queryRaw<Array<{ instant: Date | null; allocated: string | null }>>`
    SELECT GREATEST(
             (SELECT MAX(date) FROM sales_invoices),
             (SELECT MAX(date) FROM purchase_invoices),
             (SELECT MAX(date) FROM sales_returns),
             (SELECT MAX(date) FROM purchase_returns),
             (SELECT MAX(date) FROM ar_adjustments),
             (SELECT MAX(applied_at) FROM customer_deposit_applications),
             (SELECT MAX(applied_at) FROM vendor_deposit_applications),
             (SELECT MAX(COALESCE(je.date, r.created_at))
                FROM purchase_invoice_revisions r LEFT JOIN journal_entries je ON je.id = r.journal_entry_id)
           ) AS instant,
           (SELECT MAX(allocation_date) FROM payment_allocations WHERE is_cancelled = false)::text AS allocated`;
  const days = [floor, row?.instant ? businessDayOf(row.instant) : null, row?.allocated ?? null];
  return days.reduce<Day>((latest, d) => (d && d > latest ? d : latest), floor);
}

/**
 * Sales and purchase invoices whose outstanding rebuilt at the end of the data (latestSettlementDay,
 * never before `today`) differs from the stored column. Invoices dated after today are compared too.
 */
export async function findStoredOutstandingDiffs(db: Tx, today: Day, scope: AgingScope = {}): Promise<StoredOutstandingDiff[]> {
  const day = await latestSettlementDay(db, today);
  const opts = { ...scope, includeSettled: true };
  const [receivable, payable] = [await receivableDocumentsAsOf(db, day, opts), await payableDocumentsAsOf(db, day, opts)];
  const diffs = (side: AgingSide, docs: readonly AgingDocument[]): StoredOutstandingDiff[] => docs
    .filter((d) => !d.outstanding.eq(d.storedOutstanding))
    .map((d) => ({ side, document: d, difference: d.storedOutstanding.sub(d.outstanding) }));
  return [...diffs('RECEIVABLE', receivable), ...diffs('PAYABLE', payable)]
    .sort((a, b) => b.difference.abs().cmp(a.difference.abs()) || a.document.number.localeCompare(b.document.number));
}
