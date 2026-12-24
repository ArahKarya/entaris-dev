import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import type { InventoryAccountGap } from '../../audit/legacyInventoryComponents';
import { classifyComponent, drawOn, splitAccount } from '../inventoryGlAlign';
import type { AlignFacts, AlignPart } from '../inventoryGlAlignFacts';

const D = (v: number) => new Decimal(v);
const numbers = ({ taken, left }: ReturnType<typeof drawOn>) => [taken.map(Number), Number(left)];

describe('drawOn', () => {
  it('takes each amount in turn, up to the gap and only in its direction', () => {
    expect(numbers(drawOn(D(1000), [D(300), D(200)]))).toEqual([[300, 200], 500]);
    expect(numbers(drawOn(D(400), [D(300), D(200)]))).toEqual([[300, 100], 0]);
    expect(numbers(drawOn(D(-400), [D(300), D(-500)]))).toEqual([[0, -400], 0]);
    expect(numbers(drawOn(D(0), [D(300)]))).toEqual([[0], 0]);
  });
});

describe('splitAccount', () => {
  const year = { id: 'fy', name: '2510', isClosed: true } as ReturnType<AlignFacts['yearOf']>;
  const diff = (difference: number, over = {}) => ({ difference: D(difference), nonJournalOther: D(0), docTypedDuplicate: D(0), ...over });
  const gapOf = (today: object, atBaseline: object | null): InventoryAccountGap => ({ accountId: 'acc', baselineDay: atBaseline && '2511-01-01', today, atBaseline } as unknown as InventoryAccountGap);
  const note = (day: string, amount: number): AlignPart => ({ accountId: 'acc', cause: 'accepted-note', reference: `SJ-${day}`, date: new Date(day), originDate: new Date(day), amount: D(amount) });
  const facts = (over: { parts?: AlignPart[]; posted?: [string, number, open?: boolean][]; before?: number } = {}): AlignFacts => ({
    gaps: [], findings: [], blockers: [], yearOf: () => year, parts: over.parts ?? [],
    effects: { posted: (over.posted ?? []).map(([id, amount, open = false]) => ({ id, accountId: 'acc', amount: D(amount), open })), before: new Map([['acc', D(over.before ?? 0)]]) },
  });
  const split = (gap: InventoryAccountGap, f: AlignFacts) => splitAccount(gap, f).components.map((c) => [c.key, Number(c.amount)]);

  it('adds up to the gap, each document on its side of the baseline', () => {
    expect(split(gapOf(diff(900), diff(700)), facts({ parts: [note('2510-12-01', 300), note('2511-02-01', 150)] })))
      .toEqual([['acc-accepted-note-before-fy', 300], ['acc-unexplained-before', 400], ['acc-accepted-note-after-fy', 150], ['acc-unexplained-after', 50]]);
  });

  it('has no component without a gap today, whatever was corrected since the baseline', () => {
    expect(split(gapOf(diff(0), diff(-1000)), facts({ before: 1000 }))).toEqual([]);
    expect(split(gapOf(diff(0), diff(-1000)), facts())).toEqual([]);
  });

  it('counts what repairs moved since the baseline before it', () => {
    expect(split(gapOf(diff(-400), diff(-1000)), facts({ before: 600 }))).toEqual([['acc-unexplained-before', -400]]);
  });

  it('leaves out what an alignment posted for a component, also in a second journal', () => {
    const f = facts({ parts: [note('2510-12-01', 300)], posted: [['acc-accepted-note-before-fy', -200], ['acc-accepted-note-before-fy-2', -100]], before: -300 });
    expect(split(gapOf(diff(400), diff(700)), f)).toEqual([['acc-unexplained-before', 400]]);
  });

  it('without a baseline the whole gap is of after it', () => {
    expect(split(gapOf(diff(50), null), facts())).toEqual([['acc-unexplained-after', 50]]);
  });

  it('a settlement journal takes only what is left in its direction, any other document its full amount', () => {
    const settled: AlignPart = { ...note('2510-12-01', -500), cause: 'cogs-journal' };
    expect(split(gapOf(diff(100), diff(100)), facts({ parts: [note('2510-12-01', 300), settled] }))).toEqual([['acc-accepted-note-before-fy', 300], ['acc-cogs-journal-before-fy', -200]]);
    expect(split(gapOf(diff(100), diff(100)), facts({ parts: [note('2510-12-01', 300)] }))).toEqual([['acc-accepted-note-before-fy', 300], ['acc-unexplained-before', -200]]);
    expect(split(gapOf(diff(100), diff(100)), facts({ parts: [settled] }))).toEqual([['acc-cogs-journal-before-fy', 0], ['acc-unexplained-before', 100]]);
  });

  it('keeps the rows of a run that has not ended when what it wrote brought the account to 0', () => {
    const of = (open: boolean) => split(gapOf(diff(0), diff(150)), facts({
      parts: [note('2510-12-01', 100), note('2511-02-01', -50)], posted: [['acc-accepted-note-before-fy', -100, open]], before: -100,
    }));
    expect(of(true)).toEqual([['acc-unexplained-before', 50], ['acc-accepted-note-after-fy', -50]]);
    expect(of(false)).toEqual([]);
  });
});

describe('classifyComponent', () => {
  type Facts = Parameters<typeof classifyComponent>[0];
  const base: Facts = { cause: 'accepted-note', side: 'before', amount: D(100), today: null, outsideRows: false, worse: false, opposite: false, refusal: null };
  const verdict = (over: Partial<Facts>) => { const { cls, choices } = classifyComponent({ ...base, ...over }); return `${cls} ${(choices ?? []).join('|')}`.trim(); };

  it.each<[Partial<Facts>, string]>([
    [{}, 'repair apply|skip|counter:'],
    [{ cause: 'legacy-stt-cancel' }, 'handled-elsewhere'],
    [{ cause: 'partly-billed-note' }, 'handled-elsewhere'],
    [{ cause: 'skipped-cogs-journal' }, 'handled-elsewhere'],
    [{ amount: D(0) }, 'review'],
    [{ cause: 'unexplained', side: 'after' }, 'review'],
    [{ cause: 'unexplained' }, 'repair apply|skip|counter:'],
    [{ today: 'closed-year' }, 'closed-year'],
    [{ cause: 'document-rows', side: null, outsideRows: true }, 'review skip|counter:'],
    [{ outsideRows: true }, 'review'],
    [{ worse: true, opposite: true }, 'review'],
    [{ cause: 'document-rows', side: null, outsideRows: true, worse: true }, 'review'],
    [{ cause: 'cogs-journal' }, 'repair apply|skip|counter:'],
    [{ cause: 'cogs-journal', side: 'after' }, 'review skip|apply|counter:'],
    [{ opposite: true }, 'review skip|apply|counter:'],
    [{ cause: 'service-line', refusal: 'no account' }, 'review skip|counter:'],
  ])('%o -> %s', (over, expected) => {
    expect(verdict(over)).toBe(expected);
  });
});
