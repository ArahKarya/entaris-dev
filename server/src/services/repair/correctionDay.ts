// Where a repair posts a correction (services/correctionTarget.ts), asked without row locks: a dry run is READ
// ONLY, where Postgres refuses the share lock on the lock date. The posting itself still passes assertPeriodOpen.
import { fiscalYearOn } from '../../utils/periodGuard';
import { startOfBusinessDay } from '../../utils/businessDate';
import { correctionTarget, retainedEarningsCorrection, type CorrectionTarget } from '../correctionTarget';
import type { Tx } from './repairPlan';

const ROW_LOCK = / FOR SHARE$/;

const withoutRowLocks = (tx: Tx): Tx => new Proxy(tx, {
  get: (target, name) => {
    if (name !== '$queryRaw') return Reflect.get(target, name, target);
    return (query: TemplateStringsArray, ...values: unknown[]) => {
      const last = query.length - 1;
      const strings = query.map((s, i) => (i === last ? s.replace(ROW_LOCK, '') : s));
      return target.$queryRaw(Object.assign(strings, { raw: strings }) as unknown as TemplateStringsArray, ...values);
    };
  },
});

export const correctionTargetNoLock = (tx: Tx, originDay: string, now: Date): Promise<CorrectionTarget> => correctionTarget(withoutRowLocks(tx), originDay, now);

/** retainedEarningsCorrection without row locks: where a correction of no known day goes. */
export const retainedEarningsCorrectionNoLock = (tx: Tx, now: Date): Promise<CorrectionTarget> => retainedEarningsCorrection(withoutRowLocks(tx), now);

/** Name of the fiscal year that holds the day, '' when there is none. */
export const yearNameOn = async (tx: Tx, day: string): Promise<string> => (await fiscalYearOn(tx, startOfBusinessDay(day)))?.name ?? '';
