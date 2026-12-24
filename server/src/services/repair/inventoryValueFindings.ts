// Findings behind a stock value correction (plan step 11 PR-11.I3): what --suggest of
// scripts/repair/e11-inventory-value-correction.ts proposes, one row per item, and what --plan holds a line
// against. Reads only; the accountant decides in the file it writes, and inventoryValueCorrection.ts posts
// what was decided.
//
//   OUT-<item>-<year>       output of production runs valued above their cost (E6-R7), per year of the runs
//   OPEN-<movement>         an opening balance imported a second time (E3-R18)
//   COUNT-<count>-<item>    a stock count that revalued the item in its journal only (E3-R12)
//
// The last two come from the CSV of e11-legacy-inventory-audit (--audit), which detects them; the first from
// services/production/productionAudit.ts.
//
// The amount is the part still in stock (inventoryValuePortion.ts). Errors of one item change each other's
// amount, so they are worked out in the order of their keys, each on top of the ones before it.
//
// An effect that sits in the difference between ledger and value book is not proposed: 11.I2 moves the
// ledger there, and lowering both sides would leave the difference. inventoryValueGap.ts says how much.
//
// Neither is one of an item whose old COGS queue e11-cogs-queue-legacy settled at the wrong average: a part of
// the error went to COGS with it. The row says how much, and what is left in stock for the case that the
// settlement cannot be undone.
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { fiscalYearOn } from '../../utils/periodGuard';
import { loadItemValueRows, type ItemValueRow } from '../../utils/weightedAverageReplay';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { COGS_QUEUE_SCRIPT, settlingRuns } from '../inventory/legacyCogsQueue';
import { valuationBaselineDays } from '../inventory/stockAsOf';
import { assertVarianceAccountUsable } from '../inventory/varianceAccount';
import { findDocumentJournals } from '../ledger/cancelJournals';
import { isRepairSourceKey } from '../ledger/journalSource';
import { postableMappedAccount, productionConversionAccount } from '../ledger/systemRoleAccounts';
import { findOutputAboveCost, findOutputExcess } from '../production/productionAudit';
import { OPNAME_REVALUATION_LINE } from '../stockOpnameList';
import type { MappedAccount } from '../systemAccounts';
import { ROUNDING, loadLedgerGap, outputExcessInGap, type LedgerGap } from './inventoryValueGap';
import { correctionInStock, settledParts, withSettlements, type ValueStep } from './inventoryValuePortion';
import { csvColumns, readCsv } from './repairManifest';
import { rowFingerprint, type RepairPlanRow, type Tx } from './repairPlan';
import { loadSettledErrors } from './settledErrors';

/** Limits the suggestions to the items of a test. */
export interface ValueFindingScope {
  itemIds?: readonly string[];
}

const itemSelect = { id: true, code: true, name: true, accountId: true, currentStock: true, averageCost: true, stockValue: true } as const;
type Item = Prisma.InventoryItemGetPayload<{ select: typeof itemSelect }>;

interface Finding {
  key: string;
  itemId: string;
  cause: 'output-above-cost' | 'repeated-opening' | 'opname-revaluation';
  /** Documents the error comes from. */
  source: string;
  date: Date;
  /** The whole error, when it arose. */
  error: Decimal;
  /** The item's rows without the error. */
  correct: ValueStep;
  /** Set when 11.I2 corrects the effect. */
  elsewhere?: string;
  /** Set when a part of it sits in the ledger gap; without `amountKnown` the rest cannot be told. */
  inGap?: { note: string; amountKnown: boolean };
}

const money = (v: Decimal) => v.toDecimalPlaces(2).toFixed(2);
const inScope = (scope: ValueFindingScope, itemId: string) => !scope.itemIds || scope.itemIds.includes(itemId);

const ALIGNED = 'aligned by e11-inventory-gl-align';
const IN_GAP = `its journal and its movements differ, so it is in the difference between ledger and value book: ${ALIGNED}`;
const BATCH_COST = `an input was costed at its batch: ${ALIGNED}`;
const partInGap = (amount: Decimal) => `another ${money(amount)} is in the difference between ledger and value book (${ALIGNED}); that script does not correct the rest`;

type Gap = () => Promise<LedgerGap>;

async function productionFindings(tx: Tx, scope: ValueFindingScope, gap: Gap): Promise<Finding[]> {
  const runs = await findOutputAboveCost(tx);
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const all = await findOutputExcess(tx, runs);
  const scoped = new Set(all.filter((o) => inScope(scope, o.itemId)).map((o) => o.runId));
  if (scoped.size === 0) return [];
  const outputs = (await outputExcessInGap(tx, await gap(), runs, all.filter((o) => scoped.has(o.runId)))).filter((o) => inScope(scope, o.itemId));
  const years = new Map<string, string>();
  for (const id of new Set(outputs.map((o) => o.runId))) years.set(id, (await fiscalYearOn(tx, byId.get(id)!.date))?.id ?? 'no-year');
  const groups = new Map<string, typeof outputs>();
  for (const o of outputs) {
    // A run that is not proposed gets a row of its own.
    const key = o.excess.minus(o.inGap).lte(ROUNDING) ? `RUN-${o.runId}-${o.itemId}` : `OUT-${o.itemId}-${years.get(o.runId)}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  return [...groups].map(([key, own]): Finding => {
    const left = key.startsWith('RUN-');
    const excess = new Map(own.map((o) => [o.movementId, o.excess.minus(left ? 0 : o.inGap)]));
    const covered = own.reduce((sum, o) => sum.plus(o.inGap), new Decimal(0));
    return {
      key, itemId: own[0].itemId, cause: 'output-above-cost', date: byId.get(own[0].runId)!.date,
      source: [...new Set(own.map((o) => byId.get(o.runId)!.runNumber))].join(' '),
      error: own.reduce((sum, o) => sum.plus(o.excess), new Decimal(0)),
      correct: (rows) => rows.map((r) => (excess.has(r.id) ? { ...r, valueDelta: new Decimal(r.valueDelta).minus(excess.get(r.id)!) } : r)),
      ...(left ? { elsewhere: own.some((o) => o.batch) ? BATCH_COST : IN_GAP } : covered.gt(ROUNDING) ? { inGap: { note: partInGap(covered), amountKnown: true } } : {}),
    };
  });
}

const AUDIT_COLUMNS = ['section', 'cause', 'key'];

/** Record ids of the findings of one cause in the audit CSV. */
export function auditKeys(text: string, section: string, cause: string): string[] {
  const missing = AUDIT_COLUMNS.filter((c) => !csvColumns(text).includes(c));
  if (missing.length > 0) throw new Error(`The audit CSV lacks the columns: ${missing.join(', ')}`);
  return readCsv(text).filter((r) => r.section === section && r.cause === cause).map((r) => r.key);
}

async function openingFindings(tx: Tx, ids: readonly string[], scope: ValueFindingScope, gap: Gap): Promise<Finding[]> {
  const rows = await tx.stockMovement.findMany({
    where: { id: { in: [...ids] }, referenceType: 'OpeningBalance', isCancelled: false },
    select: { id: true, itemId: true, movementNumber: true, date: true, valueDelta: true, item: { select: { accountId: true } }, journalEntry: { select: { entryNumber: true } } },
    orderBy: { id: 'asc' },
  });
  const findings: Finding[] = [];
  for (const r of rows.filter(({ itemId }) => inScope(scope, itemId))) {
    const error = new Decimal(r.valueDelta.toString());
    const short = (await gap()).short([r.movementNumber, ...(r.journalEntry ? [r.journalEntry.entryNumber] : [])], await inventoryAccountFor(tx, r.item));
    findings.push({
      key: `OPEN-${r.id}`, itemId: r.itemId, cause: 'repeated-opening', source: r.movementNumber, date: r.date, error,
      correct: (all) => all.filter((m) => m.id !== r.id),
      ...(short.lte(ROUNDING) ? {} : short.gte(error.minus(ROUNDING)) ? { elsewhere: IN_GAP }
        : { inGap: { note: `${money(short)} of it never reached the ledger (${ALIGNED}), so the amount to correct cannot be told`, amountKnown: false } }),
    });
  }
  return findings;
}

/** The revaluation lines of old counts (`Revaluasi nilai <item> (<old> -> <new>): <count>`), per item on its inventory account. */
async function countFindings(tx: Tx, ids: readonly string[], scope: ValueFindingScope): Promise<Finding[]> {
  const counts = await tx.stockOpname.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, opnameNumber: true, date: true, items: { select: { item: { select: itemSelect } } } }, orderBy: { id: 'asc' },
  });
  const findings: Finding[] = [];
  for (const count of counts) {
    const items = new Map(count.items.filter((i) => inScope(scope, i.item.id)).map((i) => [i.item.id, i.item]));
    const baselines = await valuationBaselineDays(tx, [...items.keys()]);
    const journals = await findDocumentJournals(tx, `JV-${count.opnameNumber}`);
    for (const item of items.values()) {
      const accountId = await inventoryAccountFor(tx, item);
      const lines = journals.flatMap((j) => j.items.filter((l) => l.accountId === accountId && l.description?.startsWith(`${OPNAME_REVALUATION_LINE}${item.name} (`)).map((l) => ({ ...l, at: j.createdAt })));
      const error = lines.reduce((sum, l) => sum.plus(l.debit.toString()).minus(l.credit.toString()), new Decimal(0));
      if (error.isZero()) continue;
      findings.push({
        key: `COUNT-${count.id}-${item.id}`, itemId: item.id, cause: 'opname-revaluation', source: count.opnameNumber, date: count.date, error,
        correct: (rows) => [...rows, { id: `${count.id}:back`, movementNumber: '', movementType: 'Revaluation', quantity: 0, valueDelta: error.neg(), createdAt: lines[0].at, referenceType: null }],
        // Only the valuation baseline brought the new average into the value book.
        ...(baselines.has(item.id) ? {} : { elsewhere: 'the value book never took the new average: aligned by e11-inventory-gl-align' }),
      });
    }
  }
  return findings;
}

const COUNTERS: Readonly<Record<Finding['cause'], (tx: Tx) => Promise<MappedAccount>>> = {
  'output-above-cost': productionConversionAccount,
  'repeated-opening': (tx) => postableMappedAccount(tx, 'OPENING_EQUITY'),
  'opname-revaluation': assertVarianceAccountUsable,
};

/** Corrections in force: key -> their value row. */
async function correctionsInForce(tx: Tx, script: string): Promise<ReadonlyMap<string, string | null>> {
  const journals = await tx.journalEntry.findMany({
    where: { sourceKey: { startsWith: `REPAIR:${script}:` }, status: 'Submitted' }, select: { sourceKey: true, stockMovement: { select: { id: true } } },
  });
  return new Map(journals.flatMap(({ sourceKey, stockMovement }) => (
    sourceKey && isRepairSourceKey(sourceKey) ? [[sourceKey.slice(sourceKey.lastIndexOf(':') + 1), stockMovement?.id ?? null] as const] : [])));
}

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const idsIn = (keys: Iterable<string>, pattern: RegExp) => [...new Set([...keys].flatMap((k) => pattern.exec(k)?.[1] ?? []))];
const openingIds = (keys: Iterable<string>) => idsIn(keys, new RegExp(`^OPEN-(${UUID})$`));
const countIds = (keys: Iterable<string>) => idsIn(keys, new RegExp(`^COUNT-(${UUID})-${UUID}$`));
const NAMES_FINDING = /^(OUT|RUN|OPEN|COUNT)-/;

/** What a finding is worth on the stock as it is now. */
export interface Proposal {
  /** Null when nothing is to be posted, or it cannot be told how much; `note` says why. */
  amount: Decimal | null;
  note: string | null;
  /** Set when a settlement of the old COGS queue took a part of it to COGS: the runs to undo first, and what is left in stock if that is refused. */
  settled?: { by: string; left: Decimal };
}

export interface StandingFindings {
  findings: ReadonlyMap<string, Finding>;
  corrected: ReadonlyMap<string, string | null>;
  /** The proposal for `key` when the findings `earlier` of its item are posted before it. */
  propose(key: string, earlier: readonly string[]): Promise<Proposal>;
}

/** The findings of the runs, and of the openings and counts named, with those of the corrections in force. */
async function loadFindings(tx: Tx, script: string, openings: readonly string[], counts: readonly string[], scope: ValueFindingScope): Promise<StandingFindings> {
  const corrected = await correctionsInForce(tx, script);
  let loaded: Promise<LedgerGap> | null = null;
  const gap = () => (loaded ??= loadLedgerGap(tx));
  const found = [
    ...(await productionFindings(tx, scope, gap)),
    ...(await openingFindings(tx, [...openings, ...openingIds(corrected.keys())], scope, gap)),
    ...(await countFindings(tx, [...counts, ...countIds(corrected.keys())], scope)),
  ];
  const findings = new Map([...found].sort((a, b) => (a.key < b.key ? -1 : 1)).map((f) => [f.key, f]));
  const settlementsOf = await loadSettledErrors(tx, script, [...new Set(found.map((f) => f.itemId))]);
  const stepOf = (f: Finding, step: ValueStep = f.correct) => withSettlements(step, settlementsOf(f.itemId, f.key));
  const items = new Map<string, Promise<{ rows: ItemValueRow[]; stock: string }>>();
  const historyOf = (itemId: string) => {
    const load = async () => ({
      rows: await loadItemValueRows(tx, itemId), stock: (await tx.inventoryItem.findUniqueOrThrow({ where: { id: itemId }, select: { currentStock: true } })).currentStock.toString(),
    });
    const history = items.get(itemId) ?? load();
    items.set(itemId, history);
    return history;
  };
  return {
    findings, corrected,
    propose: async (key, earlier) => {
      const f = findings.get(key)!;
      if (f.elsewhere) return { amount: null, note: f.elsewhere };
      if (f.inGap && !f.inGap.amountKnown) return { amount: null, note: f.inGap.note };
      const { rows, stock } = await historyOf(f.itemId);
      // A corrected finding goes out of the history together with the value row that corrected it.
      const done = [...findings.values()].filter((o) => o.itemId === f.itemId && corrected.has(o.key))
        .map((o) => stepOf(o, (all) => o.correct(all.filter((r) => r.id !== corrected.get(o.key)))));
      const before = [...done, ...earlier.map((k) => stepOf(findings.get(k)!))];
      const part = correctionInStock(rows, before, stepOf(f), stock);
      if (part === null) return { amount: null, note: 'the value replay cannot value this item without the error' };
      const estimate = part.explained ? [] : ['the movement history does not explain the stock on hand, estimate only'];
      const settlements = settlementsOf(f.itemId, f.key);
      const parts = settledParts(before.reduce<readonly ItemValueRow[]>((left, step) => step(left), rows), f.correct, settlements);
      const settling = settlements.filter((_, i) => !parts[i].isZero());
      // With goods on hand the settlement may have taken all of it, which only its undo puts right.
      if (part.amount.isZero() && (settling.length === 0 || new Decimal(stock).lte(0))) return { amount: null, note: 'nothing of it is left in the average of the stock on hand' };
      if (settling.length > 0) {
        const [by, taken, left] = [settlingRuns(settling), money(parts.reduce((sum, p) => sum.plus(p))), money(part.amount)];
        const settledNote = `${COGS_QUEUE_SCRIPT} settled the old COGS queue of the item at this average and took ${taken} of it to COGS: undo that run (${by}), correct the value here, then run it again. When that undo is refused, correct no more than the ${left} still in the stock value`;
        return { amount: null, settled: { by, left: part.amount }, note: [settledNote, ...(f.inGap ? [f.inGap.note] : []), ...estimate].join(', ') };
      }
      const notes = [
        ...(earlier.length > 0 ? [`counts on ${earlier.join(', ')} being corrected too`] : []), ...(f.inGap ? [f.inGap.note] : []),
        ...estimate,
      ];
      return { amount: part.amount, note: notes.length > 0 ? notes.join(', ') : null };
    },
  };
}

async function suggestionRow(tx: Tx, f: Finding, { amount, note, settled }: Proposal): Promise<RepairPlanRow> {
  const item: Item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: f.itemId }, select: itemSelect });
  const year = await fiscalYearOn(tx, f.date);
  // An error of a closed year sits in its result, which is in Retained Earnings by now (question #17).
  const counter = (amount ?? settled) && (year?.isClosed ? await postableMappedAccount(tx, 'RETAINED_EARNINGS') : await COUNTERS[f.cause](tx));
  return {
    key: f.key, cls: f.elsewhere ? 'handled-elsewhere' : 'review', action: 'suggest', cause: f.cause, fingerprint: rowFingerprint('review', 'suggest', [f.key, amount]),
    fiscalYear: year?.name ?? null, yearClosed: year?.isClosed ?? false, originFiscalYear: year?.name ?? null, originClosed: year?.isClosed ?? false,
    amount: amount && new Prisma.Decimal(amount.toFixed(2)),
    detail: {
      document: item.code, accounts: counter?.accountNumber ?? null, item: item.name, source: f.source, error: money(f.error), stock: item.currentStock.toString(),
      average_cost: item.averageCost.toString(), stock_value: item.stockValue.toString(),
      average_cost_after: amount && new Decimal(item.stockValue.toString()).plus(amount).div(item.currentStock.toString()).toDecimalPlaces(6).toString(),
      ...(settled ? { left_in_stock: money(settled.left), settled_by: settled.by } : {}), note,
    },
  };
}

/** The rows of --suggest: findings not corrected yet, never written by the script itself. */
export async function suggestValueCorrections(tx: Tx, script: string, auditFile: string | null, scope: ValueFindingScope): Promise<RepairPlanRow[]> {
  const audit = auditFile === null ? null : readFileSync(auditFile, 'utf8');
  const named = (section: string, cause: string) => (audit === null ? [] : auditKeys(audit, section, cause));
  const standing = await loadFindings(tx, script, named('opening-stock-dupes', 'repeated-opening'), named('opname-revaluation', 'revaluation-without-movement'), scope);
  const rows: RepairPlanRow[] = [];
  let offered: ReadonlyMap<string, readonly string[]> = new Map();
  for (const f of standing.findings.values()) {
    if (standing.corrected.has(f.key)) continue;
    const earlier = offered.get(f.itemId) ?? [];
    const proposal = await standing.propose(f.key, earlier);
    rows.push(await suggestionRow(tx, f, proposal));
    if (proposal.amount) offered = new Map([...offered, [f.itemId, [...earlier, f.key]]]);
  }
  return rows;
}

/** The findings the lines of a plan file name as they stand now, for the items of those lines; null when no line names one. */
export async function findingsNamed(tx: Tx, script: string, lines: readonly { key: string; itemCode: string }[], scope: ValueFindingScope): Promise<StandingFindings | null> {
  const keys = lines.map((l) => l.key).filter(namesFinding);
  if (keys.length === 0) return null;
  const items = await tx.inventoryItem.findMany({ where: { code: { in: lines.map((l) => l.itemCode) } }, select: { id: true } });
  return loadFindings(tx, script, openingIds(keys), countIds(keys), { itemIds: items.map((i) => i.id).filter((id) => inScope(scope, id)) });
}

/** A key of --suggest; any other is the accountant's own and has no finding to be held against. */
export const namesFinding = (key: string): boolean => NAMES_FINDING.test(key);
