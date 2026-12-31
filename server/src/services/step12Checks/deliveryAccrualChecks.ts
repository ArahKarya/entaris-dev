// Checks of lane L6 (step 12): the month-end accrual of deliveries without an Invoice. They only read; the
// daily job, the refresh of a document and the step before the month lock are what posts.
import type { Prisma } from '@prisma/client';
import { accrualScope, dayIsOpen, monthEnd, monthOf } from '../accrual/accrualMonths';
import { notesWithPair } from '../accrual/accrualPlan';
import type { CloseCheck, CloseCheckItem, CloseCheckOutcome } from '../fiscalYearCloseTypes';
import { checkMonthAccrual, runningMonthProblems, type AccrualRefusal, type AccrualRefusalCode } from '../revenueAccrual';
import type { LaneChecks } from './types';

type Tx = Prisma.TransactionClient;
type Group = 'accrual' | 'price' | 'changed' | 'onClose';

const PRICE_CODES: readonly AccrualRefusalCode[] = ['DO_PRICE_MISSING', 'DO_VAT_MISSING'];

/**
 * Once the month is locked its pairs stay as they are, also when the year is reopened, so a note that has one and
 * changed since only warns: the close could otherwise never pass. A note without a pair still blocks, except on a
 * day of a reopened year that the close itself accrues (services/yearCloseAccrual.ts).
 */
async function groupOf(tx: Tx, month: string): Promise<(refusal: AccrualRefusal) => Group> {
  const locked = !(await dayIsOpen(tx, monthEnd(month), false));
  const accrued = locked ? await notesWithPair(tx, month) : new Set<string>();
  const closeAccrues = locked && await dayIsOpen(tx, monthEnd(month), true);
  return ({ code, deliveryOrderId }) => {
    if (deliveryOrderId !== null && code !== 'DO_COST_PENDING' && accrued.has(deliveryOrderId)) return 'changed';
    if (code === 'ACCRUAL_STALE' && closeAccrues) return 'onClose';
    return PRICE_CODES.includes(code) ? 'price' : 'accrual';
  };
}

const itemOf = (month: string, r: AccrualRefusal): CloseCheckItem => (r.deliveryOrderId === null
  ? { key: `FiscalYear:${month}`, kind: 'FiscalYear', label: monthEnd(month) }
  : { key: r.deliveryOrderId, kind: 'DeliveryOrder', label: r.doNumber ?? r.deliveryOrderId, date: monthEnd(month) });

async function outcome(tx: Tx, month: string, group: Group): Promise<CloseCheckOutcome> {
  const belongs = await groupOf(tx, month);
  const items = (await checkMonthAccrual(tx, month)).filter((r) => belongs(r) === group).map((r) => itemOf(month, r));
  return { count: items.length, items };
}

/** The year close looks at its last month; the months before it were checked when they were locked. */
const accrualCheck = (id: string, severity: CloseCheck['severity'], group: Group): CloseCheck => ({
  id,
  severity,
  run: (tx, fy) => outcome(tx, monthOf(fy.endDay), group),
  async runMonth(tx, month) {
    if (monthEnd(month.month) < month.today) return outcome(tx, month.month, group);
    const items = group === 'price' ? (await runningMonthProblems(tx, month.month)).map((r) => itemOf(month.month, r)) : [];
    return { count: items.length, items };
  },
});

/** The daily accrual posts in the name of an Admin. */
const noAccrualAdmin: CloseCheck = {
  id: 'delivery-accrual-no-admin',
  severity: 'warn',
  async run(tx) {
    if (!(await accrualScope(tx)) || (await tx.user.count({ where: { role: 'Admin', isActive: true } })) > 0) return { count: 0, items: [] };
    return { count: 1, items: [{ key: 'Role:Admin', kind: 'Role', label: 'Admin' }] };
  },
};

export const deliveryAccrualChecks: LaneChecks = {
  yearClose: [
    accrualCheck('delivery-accrual', 'block', 'accrual'),
    accrualCheck('delivery-price-missing', 'block', 'price'),
    accrualCheck('delivery-accrual-changed', 'warn', 'changed'),
    accrualCheck('delivery-accrual-on-close', 'warn', 'onClose'),
  ],
  monthEnd: [noAccrualAdmin],
};
