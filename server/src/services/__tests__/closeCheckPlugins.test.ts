// The plug-in entry point registers the receivable, customer deposit (E4-R3) and payable (PR-5.10) close checks after
// the built-in ones, as blocking and baseline-aware, then inventory vs GL (PR-6.13b) and its warning-only notes, then the step-10 checks (PR-10.X1), and the
// baseline script can name the baseline-aware ones.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import '../closeCheckPlugins';
import { Prisma } from '@prisma/client';
import { baselineCaptureChecks, closeChecks } from '../fiscalYearClose';
import { MONTH_ONLY_CHECKS } from '../monthEndOnlyChecks';
import { subledgerBaselineCovers } from '../ledger/arSubledgerCloseChecks';
import { STEP12_CLOSE_CHECKS, STEP12_MONTH_CHECKS } from '../step12Checks';

/** Without the checks of step 12: each has a test of its own (services/step12Checks). */
const olderChecks = () => closeChecks().filter((c) => !STEP12_CLOSE_CHECKS.includes(c));

describe('close check plug-ins', () => {
  it('registers the subledger checks, then inventory-vs-gl and its notes, then the step-10 registers, after the built-in checks', () => {
    const ids = olderChecks().map((c) => c.id);
    expect(ids.slice(0, 10)).toContain('do-uninvoiced');
    expect(ids.slice(10)).toEqual([
      'ar-subledger', 'customer-deposit-subledger', 'ap-subledger', 'inventory-vs-gl', 'inventory-vs-gl-notes',
      'fixed-asset-register', 'guarantee-register', 'employee-advance-register', 'reimbursement-payable-register', 'recurring-backlog', 'expense-cutoff',
    ]);
  });

  it('registers the checks of step 12: only the cost, the price and the accrual of deliveries, and purchase Invoices held by the upgrade, hold the year close', () => {
    expect(STEP12_CLOSE_CHECKS.map((c) => [c.id, c.severity])).toEqual([['do-cost-pending', 'block'], ['purchase-vat-vs-ledger', 'warn'], ['repairs-unconfirmed', 'warn'], ['counts-awaiting-approval', 'warn'],
      ['delivery-accrual', 'block'], ['delivery-price-missing', 'block'], ['delivery-accrual-changed', 'warn'], ['delivery-accrual-on-close', 'warn'],
      ['vat-status-unset', 'warn'], ['vat-item-status-missing', 'warn'], ['vat-taxable-zero', 'warn'], ['vat-report-vs-ledger', 'warn'],
      ['purchase-upgrade-hold', 'block']]);
    expect(STEP12_MONTH_CHECKS.map((c) => [c.id, c.severity])).toEqual([['past-year-open', 'warn'], ['delivery-accrual-no-admin', 'warn'], ['consignment-fee-unbilled', 'warn'], ['payment-rest-left', 'warn']]);
    expect(closeChecks()).toEqual(expect.arrayContaining([...STEP12_CLOSE_CHECKS]));
    expect(MONTH_ONLY_CHECKS).toEqual(expect.arrayContaining([...STEP12_MONTH_CHECKS]));
  });

  it.each(['id', 'en'])('every check has a title and a hint on the screen (%s)', (language) => {
    const file = path.resolve(__dirname, `../../../../client/src/locales/${language}/settings.json`);
    const texts = JSON.parse(fs.readFileSync(file, 'utf8')).fiscal.checklist.checks as Record<string, { title?: string; hint?: string }>;
    const ids = [...closeChecks(), ...MONTH_ONLY_CHECKS].map((c) => c.id);
    expect(ids.filter((id) => !texts[id]?.title || !texts[id]?.hint)).toEqual([]);
  });

  // The month-end check (services/monthEndCheck.ts) hands every other check the month's bounds: it must read its
  // rows by date, or as of the last day. A check that reads by fiscal year or compares today's balances belongs here.
  it('names the checks a month cannot run by its dates alone', () => {
    expect(closeChecks().filter((c) => c.byFiscalYear).map((c) => c.id)).toEqual(['ledger-balanced', 'ale-vs-journal', 'non-journal-ale-duplicate', 'legacy-stt-cancel']);
    expect(closeChecks().filter((c) => c.runMonth).map((c) => c.id)).toEqual(['ar-subledger', 'customer-deposit-subledger', 'ap-subledger', 'delivery-accrual', 'delivery-price-missing', 'delivery-accrual-changed', 'delivery-accrual-on-close']);
    expect(new Set([...closeChecks(), ...MONTH_ONLY_CHECKS].map((c) => c.id)).size).toBe(closeChecks().length + MONTH_ONLY_CHECKS.length);
    expect(MONTH_ONLY_CHECKS.filter((c) => !STEP12_MONTH_CHECKS.includes(c)).map((c) => [c.id, c.severity])).toEqual([['stt-unbilled', 'warn'], ['cash-unreconciled', 'warn'], ['negative-stock', 'warn']]);
  });

  it('makes the four registers blocking and baseline-aware with the subledger rule, the backlog and the cut-off warnings', () => {
    const registers = ['fixed-asset-register', 'guarantee-register', 'employee-advance-register', 'reimbursement-payable-register'];
    expect(olderChecks().slice(15).map((c) => [c.id, c.severity, !!c.baselineAware])).toEqual([
      ...registers.map((id) => [id, 'block', true]), ['recurring-backlog', 'warn', false], ['expense-cutoff', 'warn', false],
    ]);
    expect(baselineCaptureChecks(registers).map((c) => [c.id, c.baselineCovers])).toEqual(registers.map((id) => [id, subledgerBaselineCovers]));
  });

  it('makes inventory-vs-gl blocking and baseline-aware with the subledger rule, its notes a plain warning', () => {
    const inventory = closeChecks().filter((c) => c.id.startsWith('inventory-vs-gl'));
    expect(inventory.map((c) => [c.id, c.severity, !!c.baselineAware])).toEqual([
      ['inventory-vs-gl', 'block', true],
      ['inventory-vs-gl-notes', 'warn', false],
    ]);
    expect(inventory[0]!.baselineCovers).toBe(subledgerBaselineCovers);
    expect(baselineCaptureChecks(['inventory-vs-gl']).map((c) => c.id)).toEqual(['inventory-vs-gl']);
    expect(() => baselineCaptureChecks(['inventory-vs-gl-notes'])).toThrow(/not a baseline-aware close check/);
  });

  it('makes all three blocking and baseline-aware', () => {
    const plugins = closeChecks().filter((c) => c.id.endsWith('subledger'));
    expect(plugins.map((c) => [c.id, c.severity, !!c.baselineAware])).toEqual([
      ['ar-subledger', 'block', true],
      ['customer-deposit-subledger', 'block', true],
      ['ap-subledger', 'block', true],
    ]);
  });

  it('lets a baseline capture name them with --check', () => {
    expect(baselineCaptureChecks(['ar-subledger', 'customer-deposit-subledger', 'ap-subledger']).map((c) => c.id)).toEqual([
      'ar-subledger',
      'customer-deposit-subledger',
      'ap-subledger',
    ]);
  });

  it('covers a difference of the same sign that is no larger than the baseline', () => {
    const covers = (current: string, baseline: string) => subledgerBaselineCovers(new Prisma.Decimal(current), new Prisma.Decimal(baseline));
    expect(closeChecks().filter((c) => c.id.endsWith('subledger')).every((c) => c.baselineCovers === subledgerBaselineCovers)).toBe(true);
    expect(covers('1000000.00', '1000000.00')).toBe(true);
    expect(covers('400000.00', '1000000.00')).toBe(true);
    expect(covers('-400000.00', '-1000000.00')).toBe(true);
    expect(covers('1000000.01', '1000000.00')).toBe(false);
    expect(covers('-400000.00', '1000000.00')).toBe(false);
    expect(covers('400000.00', '-1000000.00')).toBe(false);
  });
});
