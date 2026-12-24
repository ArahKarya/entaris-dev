// corrections.csv (plan step 11 §2.4): the correction journals a repair proposes for rows it may not
// write itself, mostly of closed years. The accountant reviews the file and 11.G1 posts it.

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { INVENTORY_ITEM, loadControlAccountMap } from '../ledger/accountGuard';
import { REGISTER_ACCOUNT_ROLES, type RegisterAccountRole } from '../ledger/registerRoles';
import { mappedAccount } from '../systemAccounts';
import { isWriteDecision } from './repairApproval';
import { loadMoneyAccountIds } from './repairCash';
import { readCsv, writeCsv } from './repairManifest';
import type { RepairClass, RepairPlanRow, Tx } from './repairPlan';

/** 'party-adjust' is posted as a manual adjustment of the party (question #20), 'doc' is not. */
export type CorrectionKind = 'doc' | 'party-adjust';

/** One proposed journal line; the lines of a plan row form one journal. */
export interface CorrectionLine {
  kind: CorrectionKind;
  accountNumber: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  partyCode?: string | null;
  /** Takes a partyless balance, or the balance of a group or inactive account, down (plan §2.3). */
  from?: boolean;
  memo?: string;
}

/** One line of the file. `date` is blank for the business day of the apply (question #3). */
export interface CorrectionCsvRow {
  key: string;
  date: string;
  kind: CorrectionKind;
  accountNumber: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  partyCode: string | null;
  from: boolean;
  memo: string;
  /** `<script>:<row key>`, with the way out when the status is 'review'. */
  finding: string;
  originFiscalYear: string | null;
  originClosed: boolean;
  /** Revenue or expense account that Retained Earnings stands in for (question #17). */
  counter: string | null;
  /** 'review': 11.G1 refuses to post the group. */
  status: 'proposed' | 'review';
  decision: string;
}

export const CORRECTION_COLUMNS = [
  'key', 'date', 'kind', 'account_number', 'debit', 'credit', 'party_code', 'from', 'memo', 'finding',
  'origin_fy', 'origin_closed', 'counter', 'status', 'decision',
] as const;

/** Who corrects each register account (plan §2.4). */
const REGISTER_WAY_OUT: Readonly<Record<RegisterAccountRole, string>> = {
  FIXED_ASSET: 'corrected by e11-fixed-asset-register',
  ACCUM_DEPRECIATION: 'corrected by e11-fixed-asset-register',
  PROJECT_GUARANTEE: 'corrected by e11-guarantee-register',
  EMPLOYEE_ADVANCE: 'corrected by e11-employee-advance',
  EMPLOYEE_REIMBURSE_PAYABLE: 'no script corrects it, check the payment requests of the employees first',
};

const isRegister = (kind: string): kind is RegisterAccountRole => Object.hasOwn(REGISTER_WAY_OUT, kind);

/** Rows a repair script corrects itself; a proposal of theirs would correct the error a second time. */
const WRITTEN_BY_SCRIPT: readonly RepairClass[] = ['repair', 'irreversible', 'handled-elsewhere'];

/** Whether the row takes the difference of this register account down and lets no other register account grow. */
function shrinksRegister(row: RepairPlanRow, accountId: string): boolean {
  const impact = (row.impact ?? []).filter((i) => i.scope === 'register');
  const own = impact.filter((i) => i.key === accountId);
  return own.length > 0 && own.every((i) => i.after.abs().lt(i.before.abs())) && !impact.some((i) => i.after.abs().gt(i.before.abs()));
}

/** Why a line on this account may not be posted as proposed, or null. */
function refusal(kinds: readonly string[], cash: ReadonlySet<string>, row: RepairPlanRow, accountId: string): string | null {
  if (cash.has(accountId)) return 'cash account: enter the real document';
  if (kinds.includes('INVENTORY') || kinds.includes(INVENTORY_ITEM)) return 'inventory account: aligned by e11-inventory-gl-align';
  const register = kinds.find(isRegister);
  return register && !shrinksRegister(row, accountId) ? `register account: ${REGISTER_WAY_OUT[register]}` : null;
}

/**
 * The file's lines for the plan rows that propose a correction and that their script leaves alone.
 * Revenue and expense lines of a closed year become Retained Earnings, with the account they stand for
 * in `counter` (question #17). The whole journal gets status 'review' when its script holds it
 * (`correctionHold`), when the row has a choice besides 'skip' (its own script writes it if the accountant
 * decides so), when a line is on a cash or inventory account, or when a line is on a register account whose
 * difference would not shrink, or shrinks while another one grows.
 */
export async function correctionRows(tx: Tx, script: string, rows: readonly RepairPlanRow[]): Promise<CorrectionCsvRow[]> {
  const proposals = rows.flatMap((row) => (row.correction?.length && !WRITTEN_BY_SCRIPT.includes(row.cls) ? [{ row, lines: row.correction }] : []));
  if (proposals.length === 0) return [];
  const numbers = [...new Set(proposals.flatMap((p) => p.lines.map((l) => l.accountNumber)))];
  const found = await tx.account.findMany({ where: { accountNumber: { in: numbers } }, select: { id: true, accountNumber: true, rootType: true } });
  const accounts = new Map(found.map((a) => [a.accountNumber, a]));
  const kinds = await loadControlAccountMap(tx, REGISTER_ACCOUNT_ROLES);
  const cash = await loadMoneyAccountIds(tx);
  const retained = proposals.some((p) => p.row.originClosed) ? (await mappedAccount(tx, 'RETAINED_EARNINGS')).accountNumber : '';

  return proposals.flatMap(({ row, lines }) => {
    const problems = lines.map(({ accountNumber }) => {
      const account = accounts.get(accountNumber);
      return account ? refusal(kinds.get(account.id) ?? [], cash, row, account.id) : `unknown account ${accountNumber}`;
    });
    const decidable = row.choices?.some(isWriteDecision) ? `decided in ${script}: ${row.choices.join('|')}` : null;
    const wayOut = [...new Set([row.correctionHold ?? null, decidable, ...problems].filter((p) => p !== null))].join('; ');
    return lines.map((l): CorrectionCsvRow => {
      const rootType = accounts.get(l.accountNumber)?.rootType;
      const swap = row.originClosed && (rootType === 'REVENUE' || rootType === 'EXPENSE');
      return {
        key: row.key, date: '', kind: l.kind, accountNumber: swap ? retained : l.accountNumber, debit: l.debit, credit: l.credit,
        partyCode: l.partyCode ?? null, from: l.from ?? false, memo: l.memo ?? '',
        finding: `${script}:${row.key}${wayOut ? ` (${wayOut})` : ''}`,
        originFiscalYear: row.originFiscalYear, originClosed: row.originClosed, counter: swap ? l.accountNumber : null,
        status: wayOut ? 'review' : 'proposed', decision: '',
      };
    });
  });
}

const yesNo = (v: boolean): string => (v ? 'yes' : 'no');

export function writeCorrectionsCsv(file: string, rows: readonly CorrectionCsvRow[]): void {
  writeCsv(file, CORRECTION_COLUMNS, rows.map((r) => [
    r.key, r.date, r.kind, r.accountNumber, r.debit.toFixed(2), r.credit.toFixed(2), r.partyCode, yesNo(r.from), r.memo, r.finding,
    r.originFiscalYear, yesNo(r.originClosed), r.counter, r.status, r.decision,
  ]));
}

const lineSchema = z.object({
  key: z.string().trim().min(1),
  date: z.string().trim().regex(/^(\d{4}-\d{2}-\d{2})?$/),
  kind: z.enum(['doc', 'party-adjust']),
  account_number: z.string().trim().min(1),
  // A spreadsheet with an Indonesian locale writes ',' for '.'; thousand separators are refused.
  debit: z.string().trim().regex(/^(\d+([.,]\d{1,2})?)?$/),
  credit: z.string().trim().regex(/^(\d+([.,]\d{1,2})?)?$/),
  party_code: z.string().trim(),
  from: z.enum(['yes', 'no', '']),
  memo: z.string(),
  finding: z.string(),
  origin_fy: z.string().trim(),
  origin_closed: z.enum(['yes', 'no']),
  counter: z.string().trim(),
  status: z.enum(['proposed', 'review']),
  decision: z.string().trim(),
});

const amount = (text: string): Prisma.Decimal => new Prisma.Decimal(text.replace(',', '.') || 0);

/** Reads the file back (11.G1). Any line it cannot read stops the whole file, with its line number. */
export function parseCorrectionsCsv(text: string): CorrectionCsvRow[] {
  return readCsv(text).map((record, i) => {
    const parsed = lineSchema.safeParse(record);
    if (!parsed.success) {
      throw new Error(`corrections CSV line ${i + 2}: ${parsed.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ')}`);
    }
    const r = parsed.data;
    return {
      key: r.key, date: r.date, kind: r.kind, accountNumber: r.account_number, debit: amount(r.debit), credit: amount(r.credit),
      partyCode: r.party_code || null, from: r.from === 'yes', memo: r.memo, finding: r.finding,
      originFiscalYear: r.origin_fy || null, originClosed: r.origin_closed === 'yes', counter: r.counter || null,
      status: r.status, decision: r.decision,
    };
  });
}
