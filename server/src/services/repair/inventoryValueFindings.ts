// Findings behind a stock value correction (plan step 11 PR-11.I3): what --suggest of
// scripts/repair/e11-inventory-value-correction.ts proposes, one row per item. Reads only; the accountant
// decides in the file it writes, and inventoryValueCorrection.ts posts what was decided.
//
//   OUT-<item>-<year>       output of production runs valued above their cost (E6-R7), per year of the runs
//   OPEN-<movement>         an opening balance imported a second time (E3-R18)
//   COUNT-<count>-<item>    a stock count that revalued the item in its journal only (E3-R12)
//
// The last two come from the CSV of e11-legacy-inventory-audit (--audit), which detects them; the first from
// services/production/productionAudit.ts.
//
// The amount is the part still in stock: the stock on hand times the difference between the average the
// item's rows give as they are and the one they give without the error. What went out took its part along.
//
// A finding whose effect sits in the difference between ledger and value book is not proposed: 11.I2 moves
// the ledger there, and lowering both sides would leave the difference. Those are runs costed at the batch
// (E6-R3), and documents whose journal and movements differ (classes B of inventoryGlAudit.ts). The same
// components are in the inventory-components section of that audit, which names only the first few documents
// of each, so they are read here from the finders it uses.
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { fiscalYearOn } from '../../utils/periodGuard';
import { replayValueRows, type ValueReplayRow } from '../../utils/weightedAverageReplay';
import { findInventoryGlAuditRows } from '../inventory/inventoryGlAudit';
import { inventoryAccountFor } from '../inventory/itemMasterGuard';
import { valuationBaselineDays } from '../inventory/stockAsOf';
import { assertVarianceAccountUsable } from '../inventory/varianceAccount';
import { findDocumentJournals } from '../ledger/cancelJournals';
import { isRepairSourceKey } from '../ledger/journalSource';
import { postableMappedAccount, productionConversionAccount } from '../ledger/systemRoleAccounts';
import { activeValueRows, findBatchCostRuns, findOutputAboveCost, findOutputExcess } from '../production/productionAudit';
import { OPNAME_REVALUATION_LINE } from '../stockOpnameList';
import type { MappedAccount } from '../systemAccounts';
import { csvColumns, readCsv } from './repairManifest';
import { rowFingerprint, type RepairPlanRow, type Tx } from './repairPlan';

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
  correct(rows: readonly ValueReplayRow[]): ValueReplayRow[];
  /** Set when 11.I2 corrects the effect. */
  elsewhere?: string;
}

const money = (v: Decimal) => v.toDecimalPlaces(2).toFixed(2);
const inScope = (scope: ValueFindingScope, itemId: string) => !scope.itemIds || scope.itemIds.includes(itemId);

/** Numbers of the documents, journals and movements whose journal and value rows differ. */
async function numbersInGap(tx: Tx): Promise<ReadonlySet<string>> {
  const rows = (await findInventoryGlAuditRows(tx)).filter((r) => r.class === 'B');
  return new Set(rows.flatMap((r) => `${r.reference} ${r.note.replace(/[(),]/g, ' ')}`.split(/\s+/)).flatMap((n) => [n, n.replace(/^JV-(COGS-)?/, '').replace(/(-(CXL|CORR|R\d+))+$/, '')]));
}

const IN_GAP = 'its journal and its movements differ, so it is in the difference between ledger and value book: aligned by e11-inventory-gl-align';
const BATCH_COST = 'an input was costed at its batch: aligned by e11-inventory-gl-align';

async function productionFindings(tx: Tx, scope: ValueFindingScope, inGap: () => Promise<ReadonlySet<string>>): Promise<Finding[]> {
  const runs = await findOutputAboveCost(tx);
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const outputs = (await findOutputExcess(tx, runs)).filter((o) => inScope(scope, o.itemId));
  if (outputs.length === 0) return [];
  const batch = new Set((await findBatchCostRuns(tx)).filter((r) => !new Decimal(r.difference).isZero()).map((r) => r.runId));
  const gap = await inGap();
  const years = new Map<string, string>();
  for (const id of new Set(outputs.map((o) => o.runId))) years.set(id, (await fiscalYearOn(tx, byId.get(id)!.date))?.id ?? 'no-year');
  const groups = new Map<string, typeof outputs>();
  for (const o of outputs) {
    // A run that is not proposed gets a row of its own.
    const left = batch.has(o.runId) || gap.has(byId.get(o.runId)!.runNumber);
    const key = left ? `RUN-${o.runId}-${o.itemId}` : `OUT-${o.itemId}-${years.get(o.runId)}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  return [...groups].map(([key, own]): Finding => {
    const excess = new Map(own.map((o) => [o.movementId, o.excess]));
    const run = byId.get(own[0].runId)!;
    return {
      key, itemId: own[0].itemId, cause: 'output-above-cost', date: run.date,
      source: [...new Set(own.map((o) => byId.get(o.runId)!.runNumber))].join(' '),
      error: own.reduce((sum, o) => sum.plus(o.excess), new Decimal(0)),
      correct: (rows) => rows.map((r) => (excess.has(r.id) ? { ...r, valueDelta: new Decimal(r.valueDelta).minus(excess.get(r.id)!) } : r)),
      ...(key.startsWith('RUN-') ? { elsewhere: batch.has(run.runId) ? BATCH_COST : IN_GAP } : {}),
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

async function openingFindings(tx: Tx, audit: string, scope: ValueFindingScope, inGap: () => Promise<ReadonlySet<string>>): Promise<Finding[]> {
  const rows = await tx.stockMovement.findMany({
    where: { id: { in: auditKeys(audit, 'opening-stock-dupes', 'repeated-opening') }, referenceType: 'OpeningBalance', isCancelled: false },
    select: { id: true, itemId: true, movementNumber: true, date: true, valueDelta: true, journalEntry: { select: { entryNumber: true } } }, orderBy: { id: 'asc' },
  });
  const own = rows.filter((r) => inScope(scope, r.itemId));
  const gap = own.length > 0 ? await inGap() : new Set<string>();
  return own.map((r): Finding => ({
    key: `OPEN-${r.id}`, itemId: r.itemId, cause: 'repeated-opening', source: r.movementNumber, date: r.date, error: new Decimal(r.valueDelta.toString()),
    correct: (all) => all.filter((m) => m.id !== r.id),
    ...(gap.has(r.movementNumber) || (r.journalEntry && gap.has(r.journalEntry.entryNumber)) ? { elsewhere: IN_GAP } : {}),
  }));
}

/** The revaluation lines of old counts (`Revaluasi nilai <item> (<old> -> <new>): <count>`), per item on its inventory account. */
async function countFindings(tx: Tx, audit: string, scope: ValueFindingScope): Promise<Finding[]> {
  const counts = await tx.stockOpname.findMany({
    where: { id: { in: auditKeys(audit, 'opname-revaluation', 'revaluation-without-movement') } },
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
        correct: (rows) => [...rows, { id: `${count.id}:back`, movementNumber: '', movementType: 'Revaluation', quantity: 0, valueDelta: error.neg(), createdAt: lines[0].at }],
        // Only the valuation baseline brought the new average into the value book.
        ...(baselines.has(item.id) ? {} : { elsewhere: 'the value book never took the new average: aligned by e11-inventory-gl-align' }),
      });
    }
  }
  return findings;
}

/** The part of the error the stock on hand still carries, to be posted with the opposite sign; null when the replay cannot value the item. */
export function correctionInStock(rows: readonly ValueReplayRow[], corrected: readonly ValueReplayRow[], stockOnHand: Decimal.Value): { amount: Decimal; explained: boolean } | null {
  const opening = { stock: new Decimal(0), value: new Decimal(0), average: new Decimal(0) };
  const stock = new Decimal(stockOnHand);
  if (stock.lte(0)) return { amount: new Decimal(0), explained: true };
  try {
    const [now, then] = [replayValueRows(rows, opening), replayValueRows(corrected, opening)];
    if (now.stock.lte(0) || then.stock.lte(0)) return null;
    const perUnit = then.value.div(then.stock).minus(now.value.div(now.stock));
    return { amount: perUnit.times(stock).toDecimalPlaces(2), explained: now.stock.minus(stock).abs().lte('0.0005') };
  } catch {
    return null; // Stock on hand below 0 value (INVENTORY_VALUE_NEGATIVE).
  }
}

const COUNTERS: Readonly<Record<Finding['cause'], (tx: Tx) => Promise<MappedAccount>>> = {
  'output-above-cost': productionConversionAccount,
  'repeated-opening': (tx) => postableMappedAccount(tx, 'OPENING_EQUITY'),
  'opname-revaluation': assertVarianceAccountUsable,
};

async function suggestionRow(tx: Tx, f: Finding): Promise<RepairPlanRow> {
  const item: Item = await tx.inventoryItem.findUniqueOrThrow({ where: { id: f.itemId }, select: itemSelect });
  const year = await fiscalYearOn(tx, f.date);
  const rows = await activeValueRows(tx, item.id);
  const part = f.elsewhere ? null : correctionInStock(rows, f.correct(rows), item.currentStock.toString());
  const amount = part && !part.amount.isZero() ? part.amount : null;
  // An error of a closed year sits in its result, which is in Retained Earnings by now (question #17).
  const counter = amount && (year?.isClosed ? await postableMappedAccount(tx, 'RETAINED_EARNINGS') : await COUNTERS[f.cause](tx));
  const note = f.elsewhere ?? (part === null ? 'the value replay cannot value this item'
    : amount === null ? 'nothing of it is left in the average of the stock on hand'
      : part.explained ? null : 'the movement history does not explain the stock on hand, estimate only');
  return {
    key: f.key, cls: f.elsewhere ? 'handled-elsewhere' : 'review', action: 'suggest', cause: f.cause, fingerprint: rowFingerprint('review', 'suggest', [f.key, amount]),
    fiscalYear: year?.name ?? null, yearClosed: year?.isClosed ?? false, originFiscalYear: year?.name ?? null, originClosed: year?.isClosed ?? false,
    amount: amount && new Prisma.Decimal(amount.toFixed(2)),
    detail: {
      document: item.code, accounts: counter?.accountNumber ?? null, item: item.name, source: f.source, error: money(f.error), stock: item.currentStock.toString(),
      average_cost: item.averageCost.toString(), stock_value: item.stockValue.toString(),
      average_cost_after: amount && new Decimal(item.stockValue.toString()).plus(amount).div(item.currentStock.toString()).toDecimalPlaces(6).toString(), note,
    },
  };
}

/** Keys of the corrections in force. */
async function correctedKeys(tx: Tx, script: string): Promise<ReadonlySet<string>> {
  const journals = await tx.journalEntry.findMany({ where: { sourceKey: { startsWith: `REPAIR:${script}:` }, status: 'Submitted' }, select: { sourceKey: true } });
  return new Set(journals.flatMap(({ sourceKey }) => (sourceKey && isRepairSourceKey(sourceKey) ? [sourceKey.slice(sourceKey.lastIndexOf(':') + 1)] : [])));
}

/** The rows of --suggest: findings not corrected yet, never written by the script itself. */
export async function suggestValueCorrections(tx: Tx, script: string, auditFile: string | null, scope: ValueFindingScope): Promise<RepairPlanRow[]> {
  const audit = auditFile === null ? null : readFileSync(auditFile, 'utf8');
  let gap: Promise<ReadonlySet<string>> | null = null;
  const inGap = () => (gap ??= numbersInGap(tx));
  const findings = [
    ...(await productionFindings(tx, scope, inGap)),
    ...(audit === null ? [] : [...(await openingFindings(tx, audit, scope, inGap)), ...(await countFindings(tx, audit, scope))]),
  ];
  const corrected = await correctedKeys(tx, script);
  const rows: RepairPlanRow[] = [];
  for (const f of findings.filter(({ key }) => !corrected.has(key))) rows.push(await suggestionRow(tx, f));
  return rows;
}

/** The keys among `keys` whose finding was cancelled since it was suggested; a key of the accountant's own has none. */
export async function findingsGone(tx: Tx, keys: readonly string[], scope: ValueFindingScope): Promise<ReadonlySet<string>> {
  const outputs = keys.filter((k) => k.startsWith('OUT-'));
  const found = outputs.length > 0 ? new Set((await productionFindings(tx, scope, async () => new Set())).map((f) => f.key)) : new Set<string>();
  const openings = keys.filter((k) => k.startsWith('OPEN-')).map((k) => k.slice('OPEN-'.length));
  const active = new Set((await tx.stockMovement.findMany({ where: { id: { in: openings }, isCancelled: false }, select: { id: true } })).map((m) => `OPEN-${m.id}`));
  return new Set([...outputs.filter((k) => !found.has(k)), ...openings.map((id) => `OPEN-${id}`).filter((k) => !active.has(k))]);
}
