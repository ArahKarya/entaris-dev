// Differences left wider by the rows really written, and which approvals a resumed run may go on with.
import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { rowFingerprint, type ImpactRow, type RepairPlanRow } from '../repairPlan';
import { standingApprovals, widenedBy, wideningOf, wideningSchema } from '../repairWidening';

const impact = (before: number, after: number, key = 'p1'): ImpactRow =>
  ({ scope: 'party', role: 'AR', key, label: key, before: new Prisma.Decimal(before), after: new Prisma.Decimal(after) });
const row = (key: string, own: ImpactRow[], over: Partial<RepairPlanRow> = {}): RepairPlanRow => ({
  key, cls: 'review', action: 'void-ale', cause: 'impact-worse', choices: ['skip', 'apply'], fingerprint: rowFingerprint('review', 'void-ale', key), fiscalYear: null,
  yearClosed: false, originFiscalYear: null, originClosed: false, amount: null, detail: {}, impact: own, ...over,
});

/** A takes 2 off, B puts it back; the plan judges each on today's difference, the effects one after the other. */
const effects = [{ key: 'A', impact: [impact(0, -2)] }, { key: 'B', impact: [impact(-2, 0)] }];
const widening = wideningOf([row('A', [impact(0, -2)]), row('B', [impact(0, 2)])], effects);
const shown = (written?: string[]) => widenedBy(effects, written && new Set(written)).map((w) => [w.before.toNumber(), w.after.toNumber(), w.keys, w.unwritten]);

describe('widenedBy', () => {
  it('counts only the rows written, from the difference as it was before the first one', () => {
    expect(shown()).toEqual([]);
    expect(shown(['A', 'B'])).toEqual([]);
    expect(shown(['A'])).toEqual([[0, -2, ['A'], ['B']]]);
    expect(shown(['B'])).toEqual([[0, 2, ['B'], ['A']]]);
    expect(shown([])).toEqual([]);
  });
});

describe('standingApprovals', () => {
  const stands = (applied: string[], rows: RepairPlanRow[], from = widening) => [...standingApprovals(from, new Set(applied), rows).keys()];

  it('holds a row while the difference is what the rows written before it made of it', () => {
    expect(stands(['A'], [row('B', [impact(-2, 0)])])).toEqual(['B']);
    expect(stands(['A'], [row('B', [impact(-1, 1)])])).toEqual([]);
    expect(stands(['A'], [])).toEqual([]);
    expect(stands([], [row('A', [impact(0, -2)]), row('B', [impact(0, 2)])])).toEqual([]);
  });

  it('a difference no written row moved has to be the approved one', () => {
    const other = wideningOf([row('A', [impact(0, -2)]), row('C', [impact(5, 7, 'p2')])], [{ key: 'A', impact: [impact(0, -2)] }, { key: 'C', impact: [impact(5, 7, 'p2')] }]);
    expect(stands(['A'], [row('C', [impact(5, 7, 'p2')])], other)).toEqual(['C']);
    expect(stands(['A'], [row('C', [impact(4, 6, 'p2')])], other)).toEqual([]);
  });

  it('keeps the approved state through the manifest, and leaves out rows that take no decision', () => {
    const read = wideningSchema.parse(JSON.parse(JSON.stringify(widening)));
    expect(standingApprovals(read, new Set(['A']), [row('B', [impact(-2, 0)])]).get('B')).toMatchObject({ cause: 'impact-worse', impact: [{ key: 'p1' }] });
    expect(read.approved.B.impact[0].after.toFixed(2)).toBe('2.00');
    expect(wideningSchema.parse(undefined)).toEqual({ approved: {}, effects: [] });
    expect(wideningOf([row('D', [impact(0, 2)], { cls: 'closed-year', choices: undefined })], []).approved).toEqual({});
  });
});
