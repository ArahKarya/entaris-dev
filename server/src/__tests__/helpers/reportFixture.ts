import Decimal from 'decimal.js';
import type { JournalSourceType, Prisma, RootType } from '@prisma/client';
import { postJournal, type PostedJournal } from '../../services/ledger/postJournal';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import { addDays } from '../../utils/businessDate';
import { systemAccounts } from '../../services/systemAccounts';
import type { CashFlowCategory, ReportGroup } from '../../services/coa/reportAttributes';
import reportsRouter from '../../routes/reports';
import { createFiscalYear } from './periodFixture';
import { callRoute } from './routeHarness';

type Tx = Prisma.TransactionClient;

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

export interface ReportAccount {
  id: string;
  rootType: RootType;
}

/**
 * Report fixture world (plan step 9 §2.6): a fiscal year over the fixture year, a Customer and a
 * Supplier, and a mini chart of leaf accounts, one per seed pattern a report reads (cash, receivable,
 * payable, capital, revenue, expense). The leaves have no parent and no system-account role; their
 * report attributes (E2-R22) are set on each leaf, so the reports classify them like the seed
 * pattern would. mapCashAccount maps a leaf to CASH (cash flow, 9.K1); 9.A1 adds party openings,
 * 9.B1 bank statements.
 */
export interface ReportWorld {
  year: number;
  fy: { id: string; startDay: string; endDay: string };
  userId: string;
  customer: { id: string };
  supplier: { id: string };
  accounts: Record<'cash' | 'receivable' | 'payable' | 'capital' | 'revenue' | 'expense', ReportAccount>;
}

/** A parentless leaf with its report attributes set on itself (no attribute = unclassified). */
export async function reportLeaf(
  tx: Tx,
  label: string,
  rootType: RootType,
  attrs: { reportGroup?: ReportGroup; cashFlowCategory?: CashFlowCategory } = {},
): Promise<ReportAccount> {
  const a = await tx.account.create({
    data: {
      name: `IT-RF ${label}`, accountNumber: `IT-RF-${label}-${tag()}`, accountType: rootType, rootType,
      reportGroup: attrs.reportGroup ?? null, cashFlowCategory: attrs.cashFlowCategory ?? null,
    },
  });
  return { id: a.id, rootType };
}

/** Maps a fixture account to the CASH role inside the rollback transaction (read through the tx). */
export async function mapCashAccount(tx: Tx, accountId: string): Promise<void> {
  await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId, sortOrder: 900 } });
}

/** Builds the world inside the caller's rollback transaction. */
export async function createReportWorld(tx: Tx, year: number): Promise<ReportWorld> {
  const fy = await createFiscalYear(tx, { year });
  const user = await tx.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const t = tag();
  const customer = await tx.party.create({ data: { name: `IT-RF Customer ${t}`, partyType: 'Customer', isActive: true } });
  const supplier = await tx.party.create({ data: { name: `IT-RF Supplier ${t}`, partyType: 'Supplier', isActive: true } });
  return {
    year,
    fy: { id: fy.id, startDay: `${year}-01-01`, endDay: `${year}-12-31` },
    userId: user.id,
    customer: { id: customer.id },
    supplier: { id: supplier.id },
    accounts: {
      cash: await reportLeaf(tx, 'KAS', 'ASSET', { reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'CASH' }),
      receivable: await reportLeaf(tx, 'PIUTANG', 'ASSET', { reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' }),
      payable: await reportLeaf(tx, 'HUTANG', 'LIABILITY', { reportGroup: 'CURRENT_LIABILITY', cashFlowCategory: 'OPERATING' }),
      capital: await reportLeaf(tx, 'MODAL', 'EQUITY', { reportGroup: 'EQUITY', cashFlowCategory: 'FINANCING' }),
      revenue: await reportLeaf(tx, 'PENDAPATAN', 'REVENUE', { reportGroup: 'REVENUE', cashFlowCategory: 'OPERATING' }),
      expense: await reportLeaf(tx, 'BEBAN', 'EXPENSE', { reportGroup: 'OPERATING_EXPENSE', cashFlowCategory: 'OPERATING' }),
    },
  };
}

export interface ReportLine {
  accountId: string;
  debit?: Decimal.Value;
  credit?: Decimal.Value;
  partyId?: string | null;
}

/**
 * A balanced journal through the real poster (postJournal, manual account rule). `at` is a business
 * day ('YYYY-MM-DD', posted at 10:00 WIB) or an exact instant. The party rule is off: the fixture
 * leaves carry parties without an AR/AP role mapping.
 */
export function postReportJournal(
  tx: Tx,
  w: ReportWorld,
  input: { at: string | Date; lines: readonly ReportLine[]; sourceType?: JournalSourceType; narration?: string },
): Promise<PostedJournal> {
  const date = typeof input.at === 'string' ? new Date(`${input.at}T10:00:00.000+07:00`) : input.at;
  return postJournal(tx, {
    date,
    narration: input.narration ?? 'IT-RF jurnal',
    lines: input.lines.map((l) => ({
      accountId: l.accountId,
      debit: new Decimal(l.debit ?? 0).toFixed(2),
      credit: new Decimal(l.credit ?? 0).toFixed(2),
      partyId: l.partyId ?? null,
    })),
    sourceType: input.sourceType ?? 'MANUAL',
    createdBy: w.userId,
    accountRule: manualJournalRule(true),
    partyRule: 'off',
  });
}

/**
 * Volume for report routes (plan step 9 §1 rule 16): `journals` journals of `pairs` debit lines on
 * `debitId` and `pairs` credit lines on `creditId`, one journal per day from `firstDay`, amounts
 * varying per line. Returns the debit total (= the credit total).
 */
export async function postVolume(
  tx: Tx,
  w: ReportWorld,
  input: { firstDay: string; journals: number; pairs: number; debitId: string; creditId: string },
): Promise<Decimal> {
  let total = new Decimal(0);
  for (let j = 0; j < input.journals; j += 1) {
    const lines: ReportLine[] = [];
    for (let i = 0; i < input.pairs; i += 1) {
      const amount = new Decimal(1000 + j * input.pairs + i).div(100);
      lines.push({ accountId: input.debitId, debit: amount }, { accountId: input.creditId, credit: amount });
      total = total.add(amount);
    }
    await postReportJournal(tx, w, { at: addDays(input.firstDay, j), lines, narration: `IT-RF volume ${j}` });
  }
  return total;
}

interface BsNodeLike {
  id: string;
  accountId: string | null;
  balance: number;
  children: BsNodeLike[];
}

/** Sum of the balance-sheet rows without children that stand for one of `ids` (zero rows are not shown). */
function sumRowsOf(nodes: readonly BsNodeLike[], ids: ReadonlySet<string>): Decimal {
  return nodes.reduce((s, n) => s.add(n.children.length > 0
    ? sumRowsOf(n.children, ids)
    : (n.accountId && ids.has(n.accountId) ? n.balance : 0)), new Decimal(0));
}

function findNode(nodes: readonly BsNodeLike[], id: string): BsNodeLike | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const inner = findNode(n.children, id);
    if (inner) return inner;
  }
  return null;
}

const cents = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(2);

/**
 * Reports agree (plan step 9 §1 rule 13, §2.6) as of business day `day`, through the report routes
 * the user, the PDF bundle and AIRA read (lib/prisma must be mocked onto the test transaction with
 * routeHarness txPrismaProxy):
 *   1. the balance sheet balances: total assets = total liabilities + total equity;
 *   2. P/L from `fyStart` to `day` = the balance sheet's current-year profit (Laba Tahun Berjalan);
 *   3. cash flow `fyStart`..`day`: opening cash + net change = closing cash (difference 0), and the
 *      closing cash = the balance-sheet rows of the accounts mapped to CASH (read through `db`).
 * PR-9.A2 adds: aging totals = GL AR/AP.
 */
export async function assertReportsAgree(db: Tx, { day, fyStart }: { day: string; fyStart: string }): Promise<void> {
  const bs = await callRoute(reportsRouter, 'get', '/balance-sheet', { query: { date: day } });
  if (bs.status !== 200) throw new Error(`balance sheet ${day}: HTTP ${bs.status} ${JSON.stringify(bs.body)}`);
  const imbalance = cents(bs.body.totalAssets).sub(cents(bs.body.totalLiabilities)).sub(cents(bs.body.totalEquity));
  if (!imbalance.isZero()) {
    throw new Error(`balance sheet ${day} does not balance: assets ${bs.body.totalAssets}, liabilities ${bs.body.totalLiabilities}, equity ${bs.body.totalEquity}`);
  }
  const pl = await callRoute(reportsRouter, 'get', '/profit-loss', { query: { startDate: fyStart, endDate: day } });
  if (pl.status !== 200) throw new Error(`profit and loss ${fyStart}..${day}: HTTP ${pl.status} ${JSON.stringify(pl.body)}`);
  const current = findNode(bs.body.equity, 'current-profit');
  if (!current) throw new Error(`balance sheet ${day} has no current-year profit row`);
  if (!cents(pl.body.netProfit).eq(cents(current.balance))) {
    throw new Error(`P/L ${fyStart}..${day} net profit ${pl.body.netProfit} differs from the balance sheet current-year profit ${current.balance}`);
  }
  const cf = await callRoute(reportsRouter, 'get', '/cash-flow', { query: { startDate: fyStart, endDate: day } });
  if (cf.status !== 200) throw new Error(`cash flow ${fyStart}..${day}: HTTP ${cf.status} ${JSON.stringify(cf.body)}`);
  if (!cents(cf.body.difference).isZero()) {
    throw new Error(`cash flow ${fyStart}..${day}: opening ${cf.body.openingCash} + net ${cf.body.netChange} != closing ${cf.body.closingCash}`);
  }
  const cashIds = new Set(await systemAccounts.getCashAccountIds(db));
  const bsCash = sumRowsOf([...bs.body.assets, ...bs.body.liabilities, ...bs.body.equity], cashIds);
  if (!cents(cf.body.closingCash).eq(cents(bsCash))) {
    throw new Error(`cash flow closing cash ${cf.body.closingCash} on ${day} differs from the balance-sheet cash ${bsCash.toFixed(2)}`);
  }
}
