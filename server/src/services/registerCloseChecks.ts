// Year-close checks of the step-10 modules (plan step 10 PR-10.X1), plugged into the E1 checklist with
// registerCloseCheck and loaded through services/closeCheckPlugins.ts.
//
// fixed-asset-register, guarantee-register, employee-advance-register and reimbursement-payable-register
// compare each register with the ledger as of the last day of the year being closed, so documents of the next year that are already
// posted make no difference. They block (open question step 10 #17) and are baseline-aware: old
// differences are captured once at deploy, and only a new difference, or one that grew or changed sign,
// blocks (subledgerBaselineCovers). A difference is cumulative, so its key has no year.
//
// recurring-backlog and expense-cutoff only warn.
import { Prisma } from '@prisma/client';
import { findFixedAssetRegisterDiffs } from './assets/fixedAssetRegisterCheck';
import { findEmployeeAdvanceDiffs } from './employeeAdvanceCheck';
import { registerCloseCheck, type CloseCheck, type CloseCheckItem, type CloseCheckYear } from './fiscalYearClose';
import { CLOSE_CHECK_ITEM_LIMIT } from './fiscalYearCloseTypes';
import { UNKNOWN_ACCOUNT } from './guarantees/guaranteeAsOf';
import { findGuaranteeRegisterDiffs } from './guarantees/guaranteeRegisterCheck';
import { subledgerBaselineCovers } from './ledger/arSubledgerCloseChecks';
import { storedCutoverDay } from './ledger/openingBalance';
import { loadRoleTrail, type RoleTrailStep } from './ledger/roleAccountTrail';
import { findExpenseCutoff } from './paymentRequest/expenseCutoff';
import { findReimbursePayableDiffs } from './paymentRequest/reimbursePayableCheck';
import { pendingDueDays } from './recurringExecute';
import { hasSchedule, scheduleOf } from './recurringSchedule';

type Tx = Prisma.TransactionClient;

/** The part of a register finder's row the checklist needs. */
export interface RegisterDifference {
  accountId: string;
  accountNumber: string;
  name: string;
  difference: Prisma.Decimal;
}

type StepAccounts = Pick<RoleTrailStep, 'fromAccountId' | 'toAccountId'>;

/**
 * Account -> every account the reclasses link it to, itself included, in the order they joined. An
 * account no reclass touched is not in it. The steps are of all roles, so a role can join accounts that
 * only another role's balance went through.
 */
export function linkedAccounts(steps: readonly StepAccounts[]): ReadonlyMap<string, readonly string[]> {
  return steps.reduce<ReadonlyMap<string, readonly string[]>>((links, { fromAccountId: from, toAccountId: to }) => {
    const joined = [...new Set([...(links.get(from) ?? []), ...(links.get(to) ?? []), from, to])];
    return new Map([...links, ...joined.map((id) => [id, joined] as const)]);
  }, new Map());
}

const accountKey = (accountId: string): string => `Account:${accountId || 'unknown'}`;

const accountLabel = (r: RegisterDifference): string =>
  (r.accountId === UNKNOWN_ACCOUNT ? '(akun tidak tersimpan)' : `${r.accountNumber} ${r.name}`);

/**
 * One item per account, or per group of accounts that reclasses link. A reclass moves a difference
 * within its group, so the differences add up, and so do the baseline amounts captured on any of the
 * accounts (baselineKeys): the baseline holds wherever the role moves later. What a cancel leaves on the
 * former account (note remapResidue) is on the current one with the opposite sign; a sweep is dated today
 * and cannot clear it in the year being closed, and the register as a whole agrees, so it does not block.
 * The System Check keeps showing it.
 */
export function registerItems(rows: readonly RegisterDifference[], steps: readonly StepAccounts[] = []): CloseCheckItem[] {
  const links = linkedAccounts(steps);
  const groupOf = (r: RegisterDifference) => links.get(r.accountId) ?? [r.accountId];
  const firstOf = (r: RegisterDifference) => groupOf(r)[0]!;
  return [...new Map(rows.map((r) => [firstOf(r), groupOf(r)]))].flatMap(([first, group]): CloseCheckItem[] => {
    const own = rows.filter((r) => firstOf(r) === first);
    const amount = own.reduce((sum, r) => sum.add(r.difference), new Prisma.Decimal(0));
    if (amount.isZero()) return [];
    return [{
      key: accountKey(first), kind: 'Account', label: [...new Set(own.map(accountLabel))].join(' + '), amount: amount.toFixed(2),
      ...(group.length > 1 ? { baselineKeys: group.map(accountKey) } : {}),
    }];
  });
}

/** A year that ended before the cut-over has no register: the registers start with the cut-over balances. */
export async function endedBeforeCutover(tx: Tx, fy: CloseCheckYear): Promise<boolean> {
  const cutover = await storedCutoverDay(tx);
  return cutover !== null && fy.endDay < cutover;
}

function registerCheck(id: string, itemsOn: (tx: Tx, asOf: string) => Promise<CloseCheckItem[]>): CloseCheck {
  return {
    id,
    severity: 'block',
    baselineAware: true,
    baselineCovers: subledgerBaselineCovers,
    yearEndAmounts: true,
    async run(tx, fy) {
      const items = (await endedBeforeCutover(tx, fy)) ? [] : await itemsOn(tx, fy.endDay);
      return { count: items.length, items };
    },
  };
}

/** Fixed asset and accumulated depreciation accounts vs the asset register. These accounts are never reclassed. */
export const fixedAssetRegisterCloseCheck = registerCheck('fixed-asset-register', async (tx, asOf) =>
  registerItems(await findFixedAssetRegisterDiffs(tx, { asOf })));

/** Project guarantee account vs the guarantees still out. */
export const guaranteeRegisterCloseCheck = registerCheck('guarantee-register', async (tx, asOf) =>
  registerItems(await findGuaranteeRegisterDiffs(tx, { asOf }), (await loadRoleTrail(tx, 'PROJECT_GUARANTEE')).steps));

/** Employee advance account vs the advances per employee. */
export const employeeAdvanceRegisterCloseCheck = registerCheck('employee-advance-register', async (tx, asOf) =>
  registerItems(await findEmployeeAdvanceDiffs(tx, { asOf }), (await loadRoleTrail(tx, 'EMPLOYEE_ADVANCE')).steps));

/** Employee reimbursement payable vs the approved, unpaid reimbursements; the amounts are credit minus debit. */
export const reimbursementPayableRegisterCloseCheck = registerCheck('reimbursement-payable-register', async (tx, asOf) =>
  registerItems(await findReimbursePayableDiffs(tx, { asOf }), (await loadRoleTrail(tx, 'EMPLOYEE_REIMBURSE_PAYABLE')).steps));

/** Due days of active journal templates inside the year that have no journal yet; one item per due day. */
export const recurringBacklogCloseCheck: CloseCheck = {
  id: 'recurring-backlog',
  severity: 'warn',
  async run(tx, fy) {
    const templates = await tx.recurringTemplate.findMany({
      where: { isActive: true, templateType: 'journal', nextRunDate: { lt: fy.lt } },
      orderBy: [{ nextRunDate: 'asc' }, { id: 'asc' }],
    });
    const items: CloseCheckItem[] = [];
    for (const t of templates) {
      const schedule = scheduleOf(t);
      const days = hasSchedule(t.frequency) ? await pendingDueDays(tx, t.id, schedule, fy.endDay) : [schedule.nextDay];
      for (const date of days.filter((day) => day >= fy.startDay)) {
        items.push({ key: `RecurringTemplate:${t.id}:${date}`, kind: 'RecurringTemplate', label: t.name, date });
      }
    }
    return { count: items.length, items: items.slice(0, CLOSE_CHECK_ITEM_LIMIT) };
  },
};

/** Expenses employees dated in the year that another year books, or none yet: accrue them or settle them before closing. */
export const expenseCutoffCloseCheck: CloseCheck = {
  id: 'expense-cutoff',
  severity: 'warn',
  async run(tx, fy) {
    const rows = await findExpenseCutoff(tx, fy);
    const items = rows.slice(0, CLOSE_CHECK_ITEM_LIMIT).map((r) => ({
      key: `PaymentRequest:${r.requestId}`, kind: 'PaymentRequest', label: `${r.number} ${r.payeeName}`, date: r.firstDay, amount: r.amount.toFixed(2),
    }));
    return { count: rows.length, items };
  },
};

registerCloseCheck(fixedAssetRegisterCloseCheck);
registerCloseCheck(guaranteeRegisterCloseCheck);
registerCloseCheck(employeeAdvanceRegisterCloseCheck);
registerCloseCheck(reimbursementPayableRegisterCloseCheck);
registerCloseCheck(recurringBacklogCloseCheck);
registerCloseCheck(expenseCutoffCloseCheck);
