import Decimal from 'decimal.js';
import type { JournalSourceType, Prisma, RootType } from '@prisma/client';
import type { CashFlowCategory, ReportGroup } from '../../services/coa/reportAttributes';
import { postJournal, type PostedJournal } from '../../services/ledger/postJournal';
import { manualJournalRule, type PostableRule } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { setOpeningBalanceInTx } from '../../services/ledger/openingBalance';
import { roleAccountIds } from '../../services/ledger/partyRules';
import { agingAsOf, type AgingSide } from '../../services/reports/agingAsOf';
import { addDays } from '../../utils/businessDate';
import { systemAccounts } from '../../services/systemAccounts';
import reportsRouter from '../../routes/reports';
import reconciliationRouter from '../../routes/reconciliation';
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
 * payable, capital, revenue, COGS, operating expense, income tax). The leaves have no parent and no
 * system-account role, so nothing outside the test classifies them; each carries its own report
 * attributes (seed pattern values, PR-9.G1/9.G2). mapCashAccount maps a leaf to CASH (cash flow,
 * 9.K1); 9.A1 adds party openings, 9.B1 bank statements (mapWorldCash, bankStatement).
 */
export interface ReportWorld {
  year: number;
  fy: { id: string; startDay: string; endDay: string };
  userId: string;
  customer: { id: string };
  supplier: { id: string };
  accounts: Record<'cash' | 'receivable' | 'payable' | 'capital' | 'revenue' | 'cogs' | 'expense' | 'incomeTax', ReportAccount>;
}

/** A parentless leaf with its own report attributes; leave them out for an unclassified account. */
export async function leaf(
  tx: Tx,
  label: string,
  rootType: RootType,
  reportGroup: ReportGroup | null = null,
  cashFlowCategory: CashFlowCategory | null = null,
): Promise<ReportAccount> {
  const a = await tx.account.create({
    data: { name: `IT-RF ${label}`, accountNumber: `IT-RF-${label}-${tag()}`, accountType: rootType, rootType, reportGroup, cashFlowCategory },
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
      cash: await leaf(tx, 'KAS', 'ASSET', 'CURRENT_ASSET', 'CASH'),
      receivable: await leaf(tx, 'PIUTANG', 'ASSET', 'CURRENT_ASSET', 'OPERATING'),
      payable: await leaf(tx, 'HUTANG', 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING'),
      capital: await leaf(tx, 'MODAL', 'EQUITY', 'EQUITY', 'FINANCING'),
      revenue: await leaf(tx, 'PENDAPATAN', 'REVENUE', 'REVENUE', 'OPERATING'),
      cogs: await leaf(tx, 'HPP', 'EXPENSE', 'COGS', 'OPERATING'),
      expense: await leaf(tx, 'BEBAN', 'EXPENSE', 'OPERATING_EXPENSE', 'OPERATING'),
      incomeTax: await leaf(tx, 'PPH-BADAN', 'EXPENSE', 'INCOME_TAX', 'OPERATING'),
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
 * A balanced journal through the real poster (postJournal, manual account rule unless `accountRule` says
 * otherwise, e.g. DOCUMENT_RULE for a register account closed to manual journals). `at` is a business
 * day ('YYYY-MM-DD', posted at 10:00 WIB) or an exact instant. The party rule is off: the fixture
 * leaves carry parties without an AR/AP role mapping.
 */
export function postReportJournal(
  tx: Tx,
  w: ReportWorld,
  input: { at: string | Date; lines: readonly ReportLine[]; sourceType?: JournalSourceType; narration?: string; accountRule?: PostableRule },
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
    accountRule: input.accountRule ?? manualJournalRule(true),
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

/** Maps the world's cash leaf to CASH next to the accounts mapped already (a reconciliation takes only CASH accounts). */
export async function mapWorldCash(tx: Tx, w: ReportWorld): Promise<void> {
  await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: w.accounts.cash.id, sortOrder: 99 } });
  systemAccounts.invalidateCache();
}

export interface StatementLine {
  /** + money in, - money out (the ledger entry's debit - credit). */
  amount: Decimal.Value;
  desc?: string;
}

/**
 * A bank statement of the world's cash account (PR-9.B1): a Draft reconciliation dated `day` with the
 * closing `balance`, through POST /reconciliation and POST /:id/items (lib/prisma mocked onto the
 * test transaction). Returns the reconciliation and its line ids in `lines` order.
 */
export async function bankStatement(
  w: ReportWorld,
  input: { day: string; balance: Decimal.Value; lines?: readonly StatementLine[] },
): Promise<{ id: string; bookBalance: string; itemIds: string[] }> {
  const created = await callRoute(reconciliationRouter, 'post', '/', {
    body: { accountId: w.accounts.cash.id, statementDate: input.day, statementBalance: new Decimal(input.balance).toFixed(2) },
    userId: w.userId,
  });
  if (created.status !== 201) throw new Error(`bank statement ${input.day}: HTTP ${created.status} ${JSON.stringify(created.body)}`);
  const lines = input.lines ?? [];
  if (lines.length === 0) return { id: created.body.id, bookBalance: String(created.body.bookBalance), itemIds: [] };
  const items = await callRoute(reconciliationRouter, 'post', '/:id/items', {
    params: { id: created.body.id },
    body: { items: lines.map((l) => ({ statementAmount: new Decimal(l.amount).toFixed(2), statementDesc: l.desc ?? null, statementDate: input.day })) },
  });
  if (items.status !== 201) throw new Error(`bank statement lines ${input.day}: HTTP ${items.status} ${JSON.stringify(items.body)}`);
  return { id: created.body.id, bookBalance: String(created.body.bookBalance), itemIds: (items.body as Array<{ id: string }>).map((i) => i.id) };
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
 *      closing cash = the balance-sheet rows of the accounts mapped to CASH (read through `db`);
 *   4. the receivable and the payable aging as of `day` (services/reports/agingAsOf.ts): for every
 *      party in `agingParties` (the fixture parties whose history the tables hold in full, as passed
 *      to assertArApClean) the rebuilt documents, opening and adjustment equal the party's GL AR (or
 *      GL AP), so the difference row is 0.00. This is the aging = GL check: it fails when the
 *      reconstruction drops, doubles or misdates a component. The sums over every party (aging GL =
 *      GL of the side's accounts, buckets + adjustment + difference = GL per row) are sanity checks
 *      only: the difference row makes them hold by construction. The aging report route (GET
 *      /reports/aging?asOf=, PR-9.A3) must show the same GL as its total.
 */
export async function assertReportsAgree(
  db: Tx,
  { day, fyStart, agingParties = [] }: { day: string; fyStart: string; agingParties?: readonly string[] },
): Promise<void> {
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
  await assertAgingAgrees(db, 'RECEIVABLE', day, agingParties);
  await assertAgingAgrees(db, 'PAYABLE', day, agingParties);
}

const AGING_LABEL: Readonly<Record<AgingSide, { role: 'AR' | 'AP'; label: string }>> = {
  RECEIVABLE: { role: 'AR', label: 'receivable' },
  PAYABLE: { role: 'AP', label: 'payable' },
};

async function assertAgingAgrees(db: Tx, side: AgingSide, day: string, clean: readonly string[]): Promise<void> {
  const { role, label } = AGING_LABEL[side];
  const aging = await agingAsOf(db, side, day);
  const ids = await roleAccountIds(db, role, { includeFormer: true });
  const balances = await accountBalancesAsOf(db, day, { accountIds: ids });
  const gl = [...balances.values()].reduce((s, b) => s.add(b.balance.toString()), new Decimal(0));
  if (!gl.eq(aging.totals.gl.toString())) {
    throw new Error(`${label} aging ${day} totals ${aging.totals.gl.toFixed(2)}, the GL of the ${label} accounts ${gl.toFixed(2)}`);
  }
  for (const p of aging.parties) {
    if (!p.total.eq(p.gl)) throw new Error(`${label} aging ${day} party ${p.partyId}: rows add up to ${p.total.toFixed(2)}, GL ${p.gl.toFixed(2)}`);
  }
  // The report route serves the same reconstruction (PR-9.A3): its totals are the GL too.
  const route = await callRoute(reportsRouter, 'get', '/aging', { query: { type: side === 'PAYABLE' ? 'Supplier' : 'Customer', asOf: day } });
  if (route.status !== 200) throw new Error(`${label} aging route ${day}: HTTP ${route.status} ${JSON.stringify(route.body)}`);
  if (!cents(route.body.glTotal).eq(cents(gl)) || !cents(route.body.total).eq(cents(gl))) {
    throw new Error(`${label} aging route ${day}: total ${route.body.total}, glTotal ${route.body.glTotal}, the GL of the ${label} accounts ${gl.toFixed(2)}`);
  }
  for (const id of clean) {
    const p = aging.parties.find((r) => r.partyId === id);
    if (p && !p.difference.isZero()) {
      throw new Error(
        `${label} aging ${day} party ${id}: documents ${p.documentsTotal.toFixed(2)} + opening ${p.opening.toFixed(2)} + adjustment ${p.adjustments.toFixed(2)} `
        + `differ from the GL ${p.gl.toFixed(2)} by ${p.difference.toFixed(2)}`,
      );
    }
  }
}

/** Sets the company cut-over date (every opening balance's date) inside the caller's rollback transaction. */
export async function setCutoverDay(tx: Tx, day: string): Promise<void> {
  await tx.companySettings.upsert({ where: { slug: 'default' }, update: {}, create: { slug: 'default', companyName: '' } });
  await tx.$executeRaw`UPDATE company_settings SET cutover_date = ${day}::date WHERE slug = 'default'`;
}

/**
 * A party's opening receivable (AR) or payable (AP) through the one opening service, posted on the
 * cut-over day (set it first with setCutoverDay).
 */
export function partyOpening(tx: Tx, input: { partyId: string; subledger: 'AR' | 'AP'; amount: Decimal.Value; userId: string }) {
  return setOpeningBalanceInTx(tx, {
    target: { kind: 'PARTY', partyId: input.partyId, subledger: input.subledger },
    amount: new Decimal(input.amount).toFixed(2),
    userId: input.userId,
  });
}
