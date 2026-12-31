// Core of scripts/repair/e10-registers-audit.ts: the read-only audit of the fixed asset, recurring
// journal, guarantee and payment request registers the accountant reviews before step 10 changes how
// they post (plan PR-10.0, §8 item 2). Nothing is written and nothing is repaired. Sections:
//   asset-schedule        months doubled, missing or outside the useful life, totals off, entries of
//                         0, unposted entries in closed, missing or locked periods (#18)
//   asset-gl              cost and accumulated depreciation per account against the ledger, Disposed
//                         assets without a journal (#3), assets older than the books (#4), accounts
//                         outside their role, salvage above cost
//   depreciation-orphans  depreciation journals no schedule entry points at, and the reverse
//   recurring             backlog (#8), due days without a journal, schedule and key problems
//   guarantees            remainders, early or excess settlements, former accounts, 1.8 against the ledger
//   advances              advances missing from the list, settlements on a former account, cash book
//                         advances per description (#15), 1.5.6 against the ledger (#25)
//   payment-requests      requests under way (#11, #12), expenses booked in another month, bills
//                         that look doubled (#16)
//   register-accounts     free postings on register accounts in the last 12 months, per user (#14)
// A section reading a column an older database lacks reports "not available"; each section runs under
// a savepoint, so a query that still fails on an older schema reports the section "failed" with the
// database's message and the sections after it run as usual.

import { Prisma } from '@prisma/client';
import { businessDayOf, businessToday } from '../../utils/businessDate';
import { csvCell } from '../../utils/csv';
import { accountBalancesAsOf } from '../ledger/ledgerQueries';
import { missingColumns } from '../purchasing/purchaseAudit';
import { assetGlSql, assetRegisterSql, assetScheduleSql, depreciationOrphansSql, type AssetSqlOptions } from './registersAuditAssetSql';
import {
  advanceRegisterSql, advancesSql, guaranteeRegisterSql, guaranteesSql, paymentRequestsSql, registerAccountsUseSql,
} from './registersAuditMoneySql';
import { runRecurring } from './registersAuditRecurring';
import {
  ADVANCE_OPENINGS, DEPRECIATION_START, DISPOSAL_JOURNAL, GUARANTEE_OPENING, OPENING_ACCUMULATED, REGISTERS_AUDIT_CSV_COLUMNS, REGISTERS_AUDIT_SECTION_IDS,
  REQUEST_JOURNALS, liveJournal, roleAccountsSql,
  type AuditContext, type AuditFinding, type ColumnRef, type RawAuditRow, type RegistersAuditRow, type RegistersAuditSection,
  type RegistersAuditSectionId, type RegistersAuditSectionResult, type Tx,
} from './registersAuditTypes';

export type { RegistersAuditRow, RegistersAuditSectionId, RegistersAuditSectionResult } from './registersAuditTypes';
export { REGISTERS_AUDIT_SECTION_IDS } from './registersAuditTypes';

const refName = (r: ColumnRef) => `${r.table}.${r.column}`;
const cols = (table: string, ...columns: string[]): ColumnRef[] => columns.map((column) => ({ table, column }));

async function findingsOf(tx: Tx, query: Prisma.Sql): Promise<AuditFinding[]> {
  return (await tx.$queryRaw<RawAuditRow[]>(query)).map((r) => ({ ...r, date: r.date ? businessDayOf(r.date) : null }));
}

interface RegisterComparison {
  cause: string;
  /** Roles whose accounts are compared, next to the accounts the register itself uses. */
  roles: readonly string[];
  /** Per account: accountId, amount, and `disposed` = the part of assets already Disposed without a journal. */
  register: Prisma.Sql;
  what: string;
  /** Accumulated depreciation is a credit balance. */
  creditBalance?: boolean;
}

/**
 * Register against the ledger per account at the end of ctx.today, one row per account that
 * differs (amount = ledger - register). A role move with its balance leaves the documents on the old
 * account and the balance on the new one: the detail then names the reclass journals, and the
 * accounts of the role are read together.
 */
async function registerVsGl(tx: Tx, ctx: AuditContext, c: RegisterComparison): Promise<AuditFinding[]> {
  const register = new Map((await tx.$queryRaw<{ accountId: string | null; amount: string; disposed: string }[]>(c.register))
    .map((r) => [r.accountId ?? '', { amount: new Prisma.Decimal(r.amount), disposed: new Prisma.Decimal(r.disposed) }]));
  const accounts = await tx.$queryRaw<{ id: string; number: string; name: string; reclass: string | null }[]>`
    SELECT a.id, a."accountNumber" AS number, a.name,
           (SELECT string_agg(DISTINCT je.entry_number, ', ') FROM journal_entries je JOIN journal_entry_accounts ji ON ji.journal_entry_id = je.id
             WHERE ji.account_id = a.id AND ${liveJournal('je')} AND split_part(je.source_key, ':', 1) = 'REMAP'
               AND split_part(je.source_key, ':', 2) IN (${Prisma.join([...c.roles])})) AS reclass
      FROM accounts a
     WHERE a.id IN (${Prisma.join(['', ...register.keys()])}) OR a.id IN (SELECT ra.account_id FROM (${roleAccountsSql(c.roles)}) ra)
     ORDER BY a."accountNumber"`;
  const balances = await accountBalancesAsOf(tx, ctx.today, { accountIds: accounts.map((a) => a.id) });
  const zero = new Prisma.Decimal(0);
  return accounts.flatMap((a) => {
    const b = balances.get(a.id);
    const net = b ? b.debit.sub(b.credit) : zero;
    const gl = c.creditBalance ? net.neg() : net;
    const { amount, disposed } = register.get(a.id) ?? { amount: zero, disposed: zero };
    if (gl.eq(amount)) return [];
    return [{
      cause: c.cause, key: a.id, document: a.number, date: ctx.today, who: a.name, amount: gl.sub(amount).toFixed(2),
      detail: `ledger ${gl.toFixed(2)}, ${c.what} ${amount.toFixed(2)}`
        + (disposed.isZero() ? '' : `; assets Disposed without a journal ${disposed.toFixed(2)}`)
        + (a.reclass ? `; reclassed by ${a.reclass}: read the accounts of the role together` : ''),
    }];
  });
}

const assetOptions = (ctx: AuditContext): AssetSqlOptions =>
  ({ disposalJournal: ctx.has(DISPOSAL_JOURNAL), openingAccumulated: ctx.has(OPENING_ACCUMULATED), depreciationStart: ctx.has(DEPRECIATION_START) });

async function runAssetGl(tx: Tx, ctx: AuditContext): Promise<AuditFinding[]> {
  const o = assetOptions(ctx);
  return [
    ...(await registerVsGl(tx, ctx, {
      cause: 'cost-differs-from-gl', roles: ['FIXED_ASSET'], register: assetRegisterSql('COST', ctx.today, o), what: 'cost of Active assets',
    })),
    ...(await registerVsGl(tx, ctx, {
      cause: 'accumulated-differs-from-gl', roles: ['ACCUM_DEPRECIATION'], register: assetRegisterSql('ACCUM', ctx.today, o),
      what: 'accumulated depreciation of Active assets', creditBalance: true,
    })),
    ...(await findingsOf(tx, assetGlSql(o))),
  ];
}

const ROLE_MOVES = cols('system_account_role_moves', 'from_account_id');
const SOURCE = cols('journal_entries', 'source_type', 'source_key');
const REVERSAL = cols('journal_entries', 'reversed_by_id');
const PERIOD_LOCK = cols('period_lock', 'lock_date');
const CASH_BOOK = cols('cash_book_draft_rows', 'txn_type', 'journal_entry_id');
const GUARANTEES = [...cols('project_guarantees', 'journal_entry_id'), ...cols('project_guarantee_settlements', 'is_cancelled')];
const REQUESTS = [...cols('payment_requests', 'settlement_status', 'settlement_date', 'settlement_journal_id'), ...cols('payment_request_types', 'kind')];
const EXPENSE_DATES = [...cols('payment_request_lines', 'expense_date'), ...cols('payment_request_settlement_lines', 'expense_date')];

export const REGISTERS_AUDIT_SECTIONS: readonly RegistersAuditSection[] = [
  { id: 'asset-schedule', title: 'Depreciation schedules: months doubled or missing, totals, entries of 0, unposted entries in closed periods (open question #18)',
    requires: PERIOD_LOCK, optional: [OPENING_ACCUMULATED, DEPRECIATION_START], run: (tx, ctx) => findingsOf(tx, assetScheduleSql(ctx.today, assetOptions(ctx))) },
  { id: 'asset-gl', title: 'Fixed asset register against the ledger; Disposed without a journal; assets older than the books (open questions #3, #4)',
    requires: [...ROLE_MOVES, ...SOURCE], optional: [DISPOSAL_JOURNAL, OPENING_ACCUMULATED], run: runAssetGl },
  { id: 'depreciation-orphans', title: 'Depreciation journals no schedule entry points at; posted entries without a journal',
    requires: [...SOURCE, ...REVERSAL], run: (tx) => findingsOf(tx, depreciationOrphansSql()) },
  { id: 'recurring', title: 'Recurring journals: backlog, due days without a journal, schedule and key problems (open questions #8, #14)',
    requires: [...SOURCE, ...ROLE_MOVES, ...cols('recurring_templates', 'last_error')], run: runRecurring },
  { id: 'guarantees', title: 'Guarantees: remainders, settlement dates and amounts, former accounts, register against the ledger (open question #13)',
    requires: [...GUARANTEES, ...SOURCE, ...ROLE_MOVES], optional: [GUARANTEE_OPENING],
    run: async (tx, ctx) => [
      ...(await registerVsGl(tx, ctx, {
        cause: 'account-differs-from-gl', roles: ['PROJECT_GUARANTEE'], register: guaranteeRegisterSql(ctx.today, ctx.has(GUARANTEE_OPENING)),
        what: 'remainder of the guarantees deposited there',
      })),
      ...(await findingsOf(tx, guaranteesSql(ctx.has(GUARANTEE_OPENING)))),
    ] },
  { id: 'advances', title: 'Employee advances: requests, settlements and cash book rows against the ledger (open questions #15, #25)',
    requires: [...REQUESTS, ...CASH_BOOK, ...SOURCE, ...ROLE_MOVES], optional: [REQUEST_JOURNALS, ADVANCE_OPENINGS],
    run: async (tx, ctx) => [
      ...(await registerVsGl(tx, ctx, {
        cause: 'account-differs-from-gl', roles: ['EMPLOYEE_ADVANCE'], register: advanceRegisterSql(ctx.today, ctx.has(REQUEST_JOURNALS), ctx.has(ADVANCE_OPENINGS)),
        what: 'advance requests, cash book advances and opening balances per employee',
      })),
      ...(await findingsOf(tx, advancesSql())),
    ] },
  { id: 'payment-requests', title: 'Payment requests under way; expenses booked in another month; bills that look doubled (open questions #11, #12, #16)',
    requires: [...REQUESTS, ...EXPENSE_DATES], run: (tx) => findingsOf(tx, paymentRequestsSql()) },
  { id: 'register-accounts', title: 'Free postings on register accounts in the last 12 months, per user (open question #14)',
    requires: [...SOURCE, ...CASH_BOOK, ...ROLE_MOVES, ...cols('stock_movements', 'value_delta')], run: (tx, ctx) => findingsOf(tx, registerAccountsUseSql(ctx.today)) },
];

/** Runs the chosen sections (all when `only` is empty) in registry order over the caller's transaction, as of the business day of `now`. */
export async function runRegistersAudit(
  tx: Tx, opts: { only?: readonly RegistersAuditSectionId[]; now?: Date } = {},
): Promise<RegistersAuditSectionResult[]> {
  const only = opts.only ?? [];
  const chosen = only.length === 0 ? REGISTERS_AUDIT_SECTIONS : REGISTERS_AUDIT_SECTIONS.filter((s) => only.includes(s.id));
  const refs = chosen.flatMap((s) => [...s.requires, ...(s.optional ?? [])]);
  const missing = new Set(await missingColumns(tx, [...new Map(refs.map((r) => [refName(r), r])).values()]));
  const ctx: AuditContext = { today: businessToday(opts.now), has: (ref) => !missing.has(refName(ref)) };
  const results: RegistersAuditSectionResult[] = [];
  for (const s of chosen) {
    const lacking = s.requires.map(refName).filter((n) => missing.has(n));
    results.push(lacking.length > 0
      ? { id: s.id, title: s.title, unavailable: lacking, failed: null, rows: [] }
      : { id: s.id, title: s.title, unavailable: null, ...(await runGuarded(tx, s, ctx)) });
  }
  return results;
}

/** Runs one section under a savepoint, so an error it hits leaves the snapshot usable for the next one. */
async function runGuarded(tx: Tx, s: RegistersAuditSection, ctx: AuditContext): Promise<Pick<RegistersAuditSectionResult, 'failed' | 'rows'>> {
  await tx.$executeRaw`SAVEPOINT registers_audit_section`;
  try {
    const rows = (await s.run(tx, ctx)).map((r) => ({ section: s.id, ...r }));
    await tx.$executeRaw`RELEASE SAVEPOINT registers_audit_section`;
    return { failed: null, rows };
  } catch (e) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT registers_audit_section`;
    return { failed: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim(), rows: [] };
  }
}

const statusRow = (id: RegistersAuditSectionId, cause: string, detail: string): RegistersAuditRow =>
  ({ section: id, cause, key: '', document: '', date: null, who: null, amount: null, detail });

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/** A cell of the CSV: a plain number in `amount` stays a number (a negative one too); everything else keeps the formula guard. */
const cellOf = (r: RegistersAuditRow, c: (typeof REGISTERS_AUDIT_CSV_COLUMNS)[number]): string =>
  (c === 'amount' && r.amount !== null && PLAIN_NUMBER.test(r.amount) ? r.amount : csvCell(r[c]));

/** One CSV for the accountant; a section that is not available or failed gets one row saying so. */
export function registersAuditCsv(results: readonly RegistersAuditSectionResult[]): string {
  const lines = results.flatMap((s) => {
    const rows: RegistersAuditRow[] = s.unavailable
      ? [statusRow(s.id, 'not-available', `missing columns: ${s.unavailable.join(', ')}`)]
      : s.failed !== null ? [statusRow(s.id, 'failed', s.failed)] : s.rows;
    return rows.map((r) => REGISTERS_AUDIT_CSV_COLUMNS.map((c) => cellOf(r, c)).join(','));
  });
  return `${[REGISTERS_AUDIT_CSV_COLUMNS.join(','), ...lines].join('\n')}\n`;
}

export interface RegistersAuditCliOptions {
  out: string | null;
  sections: RegistersAuditSectionId[];
}

const isSectionId = (v: string): v is RegistersAuditSectionId => (REGISTERS_AUDIT_SECTION_IDS as readonly string[]).includes(v);

/** Command line of the audit: read-only, so no --apply. */
export function parseRegistersAuditArgs(argv: readonly string[]): RegistersAuditCliOptions {
  const opts: RegistersAuditCliOptions = { out: null, sections: [] };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = value(i++, a);
    else if (a === '--section') {
      const id = value(i++, a);
      if (!isSectionId(id)) throw new Error(`Unknown section ${id} (known: ${REGISTERS_AUDIT_SECTION_IDS.join(', ')})`);
      if (!opts.sections.includes(id)) opts.sections = [...opts.sections, id];
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}
