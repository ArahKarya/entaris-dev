// Cash flow from the ledger (GET /api/reports/cash-flow; E2-R20, plan step 9 §2.5), direct method.
//
// Cash = the accounts mapped to the CASH role, by id (systemAccounts.getCashAccountIds, E2-R19).
// Opening and closing cash are their ledger balances at the end of the day before the range and at
// its end. A flow is a journal that touches cash inside the range, except:
//   - OPENING journals (open question #11): an opening balance is not a flow; the cash it books
//     inside the range is added to the opening cash instead (openingBalanceEntries);
//   - close journals (closeJournals.ts), which should never touch cash: one that does is not a
//     flow, so its cash shows only in difference;
//   - a journal whose lines are all cash accounts (a transfer between banks): no counterpart line.
// The net cash of a balanced journal equals the sum of its counterpart lines (credit - debit), so
// each counterpart line carries exactly its own value: settling a 280 m receivable net of a 2.5 m
// commission is +280 m against the receivable and -2.5 m against the expense, 277.5 m in cash.
// A counterpart is placed by its effective cash flow category (services/coa/reportAttributes.ts),
// except that every line of a journal holding a fixed-asset account (fixedAssetAccountIds) is
// investing, the gain or loss on a disposal included (G-51); a CASH-mapped account is never the
// fixed asset. The detail is one row per counterpart account and section; the disposal journals of
// registered assets are one row together (kind assetSale, the cash received), not cost, accumulated
// depreciation and gain apart. A counterpart without a
// usable category (none, NON_CASH, or CASH on an account not mapped as cash) stays in operating and
// is listed in meta.review. difference = opening + net change - closing is 0 unless a journal on cash
// is unbalanced per document or a close journal touches cash.
//
// Every figure comes from the active ledger rows through ledgerQueries (one SQL GROUP BY per call,
// no take); Decimal until the response.
import { Prisma, type RootType } from '@prisma/client';
import { ASSET_CANCELLED } from '../assets/assetJournalLink';
import { systemAccounts } from '../systemAccounts';
import { accountBalancesAsOf, accountMovements, type Day, type LedgerFilter, type Movement } from '../ledger/ledgerQueries';
import { resolveReportAttributes, type CashFlowCategory } from '../coa/reportAttributes';
import { compareAccountNumber } from '../../utils/accountSort';
import { addDays } from '../../utils/businessDate';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account' | 'systemAccountMapping' | 'fixedAsset'>;
type Decimal = Prisma.Decimal;

export const FLOW_SECTIONS = ['operating', 'investing', 'financing'] as const;
export type FlowSection = (typeof FLOW_SECTIONS)[number];

export interface FlowAccount {
  id: string;
  accountNumber: string;
  name: string;
}

/** One counterpart account in a section; `name` and `amount` are the fields the old report had. */
export interface CashFlowDetail {
  /** Null on the assetSale row, which stands for several accounts. */
  accountId: string | null;
  accountNumber: string;
  name: string;
  amount: number;
  /** Only on the row of the asset disposals (always in investing). */
  kind?: 'assetSale';
}

/** A counterpart placed in operating for want of a usable cash flow category. */
export interface CashFlowReview extends CashFlowDetail {
  cashFlowCategory: CashFlowCategory | null;
}

export interface CashFlowReport {
  startDate: Day;
  endDate: Day;
  operating: number;
  investing: number;
  financing: number;
  netChange: number;
  details: Record<FlowSection, CashFlowDetail[]>;
  /** Cash at the end of the day before startDate, plus the cash of OPENING journals in the range. */
  openingCash: number;
  /** The part of openingCash booked by OPENING journals inside the range. */
  openingBalanceEntries: number;
  closingCash: number;
  /** openingCash + netChange - closingCash; 0 on a sound ledger. */
  difference: number;
  meta: { cashAccountIds: string[]; review: CashFlowReview[] };
}

const ZERO = new Prisma.Decimal(0);
/** Journal sources that are never a cash flow (#11 and close journals); the dashboard widget uses them too. */
export const FLOW_EXCLUDED: LedgerFilter['excludeSourceTypes'] = ['OPENING', 'FY_CLOSE'];
const SECTION_OF: Partial<Record<CashFlowCategory, FlowSection>> = {
  OPERATING: 'operating',
  INVESTING: 'investing',
  FINANCING: 'financing',
};

const received = (m: Movement | undefined): Decimal => (m ? m.credit.sub(m.debit) : ZERO);
const net = (rows: ReadonlyMap<string, { debit: Decimal; credit: Decimal }>): Decimal =>
  [...rows.values()].reduce((s, m) => s.add(m.debit).sub(m.credit), ZERO);
const money = (d: Decimal): number => d.toDecimalPlaces(2).toNumber();

export interface ClassifyInput {
  cashIds: ReadonlySet<string>;
  /** Every line of the cash journals in the range, per account. */
  cashJournalLines: ReadonlyMap<string, Movement>;
  /** The part of cashJournalLines in journals that also hold a fixed-asset account. */
  fixedAssetJournalLines: ReadonlyMap<string, Movement>;
  /** The part of fixedAssetJournalLines in the disposal journals of registered assets. */
  assetSaleLines?: ReadonlyMap<string, Movement>;
  accounts: ReadonlyMap<string, FlowAccount>;
  categoryOf: (accountId: string) => CashFlowCategory | null;
}

export interface Classified {
  totals: Record<FlowSection, Decimal>;
  details: Record<FlowSection, Array<{ account: FlowAccount; amount: Decimal }>>;
  /** Cash of the asset disposals, inside totals.investing and not in its details. */
  assetSale: Decimal;
  review: Array<{ account: FlowAccount; amount: Decimal; category: CashFlowCategory | null }>;
}

/** Places every counterpart line of the cash journals in a section (pure). */
export function classifyCashFlow(input: ClassifyInput): Classified {
  const totals: Record<FlowSection, Decimal> = { operating: ZERO, investing: ZERO, financing: ZERO };
  const details: Classified['details'] = { operating: [], investing: [], financing: [] };
  const review: Classified['review'] = [];
  let assetSale: Decimal = ZERO;
  const add = (section: FlowSection, account: FlowAccount, amount: Decimal) => {
    if (amount.isZero()) return;
    totals[section] = totals[section].add(amount);
    details[section].push({ account, amount });
  };
  for (const [accountId, lines] of input.cashJournalLines) {
    if (input.cashIds.has(accountId)) continue;
    const account = input.accounts.get(accountId) ?? { id: accountId, accountNumber: '', name: accountId };
    const fixedAll = received(input.fixedAssetJournalLines.get(accountId));
    const salePart = received(input.assetSaleLines?.get(accountId));
    assetSale = assetSale.add(salePart);
    const fixedPart = fixedAll.sub(salePart);
    const rest = received(lines).sub(fixedAll);
    const category = input.categoryOf(accountId);
    const section = category ? SECTION_OF[category] : undefined;
    // One row per counterpart account and section: an INVESTING account keeps both parts in one row.
    if (section === 'investing') {
      add('investing', account, fixedPart.add(rest));
      continue;
    }
    add('investing', account, fixedPart);
    add(section ?? 'operating', account, rest);
    if (!section && !rest.isZero()) review.push({ account, amount: rest, category });
  }
  const byNumber = (a: { account: FlowAccount }, b: { account: FlowAccount }) =>
    compareAccountNumber(a.account.accountNumber, b.account.accountNumber);
  for (const section of FLOW_SECTIONS) details[section].sort(byNumber);
  review.sort(byNumber);
  return { totals: { ...totals, investing: totals.investing.add(assetSale) }, details, assetSale, review };
}

const sumBalances = (rows: ReadonlyMap<string, { balance: Decimal }>): Decimal =>
  [...rows.values()].reduce((s, r) => s.add(r.balance), ZERO);

interface AttributeRow extends FlowAccount {
  rootType: RootType;
  parentId: string | null;
  reportGroup: string | null;
  cashFlowCategory: string | null;
}

/**
 * The fixed-asset accounts by id: those mapped to FIXED_ASSET or ACCUM_DEPRECIATION and those the
 * asset register posts to. Not the attribute pair NON_CURRENT_ASSET + INVESTING: Piutang Owner
 * (1.2.3) and Uang Jaminan (1.8) carry it too (open question #1), and a journal holding one of them
 * keeps its operating lines in operating.
 */
async function fixedAssetAccountIds(db: Db): Promise<Set<string>> {
  const mapped = await db.systemAccountMapping.findMany({
    where: { role: { in: ['FIXED_ASSET', 'ACCUM_DEPRECIATION'] } }, select: { accountId: true },
  });
  const registered = await db.fixedAsset.findMany({
    where: { status: { not: ASSET_CANCELLED } },
    distinct: ['assetAccountId', 'accumulatedDepAccountId'], select: { assetAccountId: true, accumulatedDepAccountId: true },
  });
  return new Set([...mapped.map((m) => m.accountId), ...registered.flatMap((a) => (a.accumulatedDepAccountId ? [a.assetAccountId, a.accumulatedDepAccountId] : [a.assetAccountId]))]);
}

/** The disposal journals of the registered assets. */
async function disposalJournalIds(db: Db): Promise<string[]> {
  const sold = await db.fixedAsset.findMany({
    where: { disposalJournalEntryId: { not: null } }, select: { disposalJournalEntryId: true },
  });
  return sold.flatMap((a) => (a.disposalJournalEntryId ? [a.disposalJournalEntryId] : []));
}

/** The cash flow report of the inclusive business days start..end. */
export async function computeCashFlow(db: Db, range: { start: Day; end: Day }): Promise<CashFlowReport> {
  const cashIds = await systemAccounts.getCashAccountIds(db);
  const cash = { accountIds: cashIds };
  // Range errors (start after end, malformed day) surface here first, as REPORT_* BusinessErrors.
  const cashAll = await accountMovements(db, range, cash);
  const cashNoOpening = await accountMovements(db, range, { ...cash, excludeSourceTypes: ['OPENING'] });
  const before = await accountBalancesAsOf(db, addDays(range.start, -1), cash);
  const closing = await accountBalancesAsOf(db, range.end, cash);

  const rows: AttributeRow[] = await db.account.findMany({
    select: { id: true, accountNumber: true, name: true, rootType: true, parentId: true, reportGroup: true, cashFlowCategory: true },
  });
  const attributes = resolveReportAttributes(rows);
  // A CASH-mapped account is cash, never the fixed asset that turns a journal into investing.
  const cashSet = new Set(cashIds);
  const fixedIds = [...await fixedAssetAccountIds(db)].filter((id) => !cashSet.has(id));
  const cashJournalLines = await accountMovements(db, range, { excludeSourceTypes: FLOW_EXCLUDED, inDocumentsTouching: [cashIds] });
  const fixedAssetJournalLines = fixedIds.length > 0
    ? await accountMovements(db, range, { excludeSourceTypes: FLOW_EXCLUDED, inDocumentsTouching: [cashIds, fixedIds] })
    : new Map<string, Movement>();

  const saleJournals = fixedIds.length > 0 ? await disposalJournalIds(db) : [];
  const assetSaleLines = saleJournals.length > 0
    ? await accountMovements(db, range, { excludeSourceTypes: FLOW_EXCLUDED, inDocumentsTouching: [cashIds, fixedIds], journalIds: saleJournals })
    : new Map<string, Movement>();

  const { totals, details, assetSale, review } = classifyCashFlow({
    cashIds: cashSet,
    cashJournalLines,
    fixedAssetJournalLines,
    assetSaleLines,
    accounts: new Map(rows.map((a) => [a.id, a])),
    categoryOf: (id) => attributes.get(id)?.cashFlowCategory.value ?? null,
  });

  const openingBalanceEntries = net(cashAll).sub(net(cashNoOpening));
  const openingCash = sumBalances(before).add(openingBalanceEntries);
  const closingCash = sumBalances(closing);
  const netChange = totals.operating.add(totals.investing).add(totals.financing);
  const detail = (d: { account: FlowAccount; amount: Decimal }): CashFlowDetail => ({
    accountId: d.account.id, accountNumber: d.account.accountNumber, name: d.account.name, amount: money(d.amount),
  });
  const saleRow: CashFlowDetail[] = assetSale.isZero()
    ? []
    : [{ accountId: null, accountNumber: '', name: 'Penjualan aset tetap', amount: money(assetSale), kind: 'assetSale' }];
  return {
    startDate: range.start,
    endDate: range.end,
    operating: money(totals.operating),
    investing: money(totals.investing),
    financing: money(totals.financing),
    netChange: money(netChange),
    details: { operating: details.operating.map(detail), investing: [...details.investing.map(detail), ...saleRow], financing: details.financing.map(detail) },
    openingCash: money(openingCash),
    openingBalanceEntries: money(openingBalanceEntries),
    closingCash: money(closingCash),
    difference: money(openingCash.add(netChange).sub(closingCash)),
    meta: { cashAccountIds: cashIds, review: review.map((r) => ({ ...detail(r), cashFlowCategory: r.category })) },
  };
}
