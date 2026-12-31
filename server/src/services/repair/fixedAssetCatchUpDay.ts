// The day the journal of an old disposal is posted on, and which account carries its result (step 12, number 36).
// The rule is the shared one of corrections (correctionTarget.ts): in the year of the disposal while that year
// can still be corrected, else against retained earnings in the oldest open year. On top of it, the journal
// cannot come before the register counts the asset, nor before the last depreciation it clears.
import { addDays, businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { fiscalYearOn, nextOpenYearDay, openDayInYear } from '../../utils/periodGuard';
import { CORRECTION_REOPEN_FIRST, correctionTarget, type CorrectionTarget } from '../correctionTarget';
import { NotReady } from './fixedAssetAnswers';
import type { Tx } from './repairPlan';

export interface CatchUpDay {
  day: string;
  fiscalYear: string;
  contra: Extract<CorrectionTarget, { kind: 'POST' }>['contra'];
}

const ROW_LOCK = / FOR SHARE$/;

/** `tx` for a service that share-locks a row it only reads: a dry run is READ ONLY, where Postgres refuses that lock. */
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

async function lockDay(tx: Tx): Promise<string | null> {
  const [lock] = await tx.$queryRaw<{ day: string | null }[]>`SELECT lock_date::text AS day FROM period_lock WHERE id = 1`;
  return lock?.day ?? null;
}

/** postingDayFor (services/ledger/postingDay.ts) without its lock on the lock date; null when no such day has come yet. */
export async function postingDayNoLock(tx: Tx, day: string, now: Date): Promise<string | null> {
  const lock = await lockDay(tx);
  const from = lock !== null && lock >= day ? addDays(lock, 1) : day;
  const posting = await nextOpenYearDay(tx, from).catch((e: unknown) => { if (e instanceof BusinessError) return null; throw e; });
  return posting !== null && posting <= businessToday(now) ? posting : null;
}

/** The first day from `day` on that takes a posting, in its own year when that is open. */
async function openDayFrom(tx: Tx, day: string, now: Date): Promise<string | null> {
  const year = await fiscalYearOn(tx, startOfBusinessDay(day));
  const own = year && !year.isClosed ? openDayInYear(year, day, await lockDay(tx)) : null;
  return own !== null && own <= businessToday(now) ? own : postingDayNoLock(tx, day, now);
}

const yearName = async (tx: Tx, day: string): Promise<string> => (await fiscalYearOn(tx, startOfBusinessDay(day)))?.name ?? '';

/** `notBefore`: days the journal may not come before. When they push it into a later year, that year does not carry the result either. */
export async function catchUpDay(tx: Tx, disposedOn: string, notBefore: readonly string[], now: Date): Promise<CatchUpDay> {
  const target = await correctionTarget(withoutRowLocks(tx), disposedOn, now);
  if (target.kind === 'REFUSED') throw new NotReady(target.code === CORRECTION_REOPEN_FIRST ? 'reopen-first' : 'no-open-day', target.message);
  const fiscalYear = await yearName(tx, target.day);
  const floor = notBefore.filter((d) => d > target.day).sort().at(-1);
  if (floor === undefined) return { day: target.day, fiscalYear, contra: target.contra };
  const day = await openDayFrom(tx, floor, now);
  if (day === null) throw new NotReady('no-open-day', `the journal cannot come before ${floor}, and no day from then on takes a posting yet`);
  const landed = await yearName(tx, day);
  return { day, fiscalYear: landed, contra: landed === fiscalYear ? target.contra : 'RETAINED_EARNINGS' };
}
