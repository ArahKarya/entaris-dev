// Differences a repair leaves wider because an opposite old error is still there (plan step 11 PR-11.L1, 11.L2,
// 11.S4 against 11.S1). The dry run puts them in the manifest: an apply reports the difference of the rows it
// really wrote, and a resumed run judges the rows still to write as they were approved. Pure.

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { worsens } from './repairImpact';
import { needsApproval, type ApprovedImpact, type ImpactRow, type RepairPlanRow } from './repairPlan';

export interface RowEffect {
  key: string;
  impact: readonly ImpactRow[];
}

export interface PlanWidening {
  /**
   * Rows of the approval that widen a difference, by key, as the plan showed them. Their fingerprint holds these
   * amounts, so others than the approved ones match no row.
   */
  approved: Readonly<Record<string, ApprovedImpact>>;
  /** What every row to write does under its decision, in the order of the apply, each from where the ones before it leave the difference. */
  effects: readonly RowEffect[];
}

const amount = z.string().transform((v) => new Prisma.Decimal(v));
const impactSchema = z.array(z.object({
  scope: z.enum(['party', 'register']), role: z.string(), key: z.string(), label: z.string(), before: amount, after: amount,
}));
/** Absent in a manifest from before it was kept: nothing is reported or held then. */
export const wideningSchema = z.object({
  approved: z.record(z.string(), z.object({ cause: z.string().optional(), impact: impactSchema })),
  effects: z.array(z.object({ key: z.string(), impact: impactSchema })),
}).default({ approved: {}, effects: [] });

export interface WidenedDifference extends ImpactRow {
  /** Rows that move it. */
  keys: readonly string[];
  /** Rows approved to move it as well that were not written. */
  unwritten: readonly string[];
}

export const impactId = (i: Pick<ImpactRow, 'scope' | 'role' | 'key'>): string => `${i.scope} ${i.role} ${i.key}`;

const deltaOf = (i: ImpactRow): Prisma.Decimal => i.after.minus(i.before);
const sum = (values: readonly Prisma.Decimal[]): Prisma.Decimal => values.reduce((s, v) => s.plus(v), new Prisma.Decimal(0));

export function wideningOf(rows: readonly RepairPlanRow[], effects: readonly RowEffect[]): PlanWidening {
  const widening = rows.filter((r) => needsApproval(r) && worsens(r.impact ?? []));
  return {
    approved: Object.fromEntries(widening.map((r) => [r.key, { cause: r.cause, impact: r.impact ?? [] }])),
    effects: effects.filter((e) => e.impact.length > 0),
  };
}

/** Differences that the rows together leave wider than they were; `written` limits them to the rows that were really written. */
export function widenedBy(effects: readonly RowEffect[], written?: ReadonlySet<string>): WidenedDifference[] {
  const moves = effects.flatMap(({ key, impact }) => impact.map((i) => ({ key, impact: i, target: impactId(i) })));
  return [...new Set(moves.map((m) => m.target))].sort().flatMap((target) => {
    const group = moves.filter((m) => m.target === target);
    const moving = group.filter((m) => !deltaOf(m.impact).isZero());
    const done = moving.filter((m) => !written || written.has(m.key));
    // The first one starts from the difference as it was, also when it was not written.
    const { impact } = group[0];
    const total: WidenedDifference = {
      ...impact, after: impact.before.plus(sum(done.map((m) => deltaOf(m.impact)))),
      keys: done.map((m) => m.key), unwritten: moving.filter((m) => !done.includes(m)).map((m) => m.key),
    };
    return worsens([total]) ? [total] : [];
  });
}

/**
 * The approved states a resumed run may go on with, by key. The rows it wrote before the interruption moved the
 * differences these rows were approved on; a state holds only while each difference is what those rows made of
 * it. After any other change the row is judged as it is now, and so counts as changed since the plan. `rows`: the
 * plan of this moment, in the order the script judged it.
 */
export function standingApprovals({ approved, effects }: PlanWidening, applied: ReadonlySet<string>, rows: readonly RepairPlanRow[]): Map<string, ApprovedImpact> {
  if (applied.size === 0) return new Map();
  const beforeOf = (all: readonly RowEffect[], target: string): Prisma.Decimal | undefined =>
    all.flatMap((e) => e.impact).find((i) => impactId(i) === target)?.before;
  const now = rows.map((r): RowEffect => ({ key: r.key, impact: r.impact ?? [] }));
  const stands = (key: string, planned: ImpactRow): boolean => {
    const target = impactId(planned);
    const moved = effects.filter((e) => applied.has(e.key)).flatMap((e) => e.impact).filter((i) => impactId(i) === target);
    if (moved.length === 0) return beforeOf(now.filter((e) => e.key === key), target)?.eq(planned.before) ?? false;
    return beforeOf(now, target)?.eq(sum([beforeOf(effects, target)!, ...moved.map(deltaOf)])) ?? false;
  };
  return new Map(Object.entries(approved).filter(([key, { impact }]) => !applied.has(key) && impact.every((i) => stands(key, i))));
}
