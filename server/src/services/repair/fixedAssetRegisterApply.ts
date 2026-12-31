// Writes the approved rows of the fixed asset register repair (fixedAssetRegister.ts) through the step-10 asset
// services, voidJournalInTx and postRepairJournal, and takes a run back.
//
// Every row is measured by findFixedAssetRegisterDiffs before and after it is written, and rolls its batch
// back when an account it posts to would end further from the register, or when the services arrive at other figures than
// the plan the accountant approved.
import type { RootType } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { cancelTrail } from '../../utils/cancelClaim';
import { voidJournalInTx } from '../../utils/journalCancel';
import { businessDay, fiscalYearOn } from '../../utils/periodGuard';
import { cancelDisposalInTx, disposeFixedAssetInTx } from '../assets/fixedAssetDisposal';
import { confirmLegacyAssetInTx } from '../assets/fixedAssetLegacy';
import { postDepreciationArrearsInTx } from '../assets/fixedAssetPosting';
import { findOrphanDepreciationJournals } from '../assets/fixedAssetRegisterCheck';
import { ASSET_KEY, NotReady, answersOf, bookedAnswer } from './fixedAssetAnswers';
import { OLD_DISPOSAL_INCLUDE, planCatchUp, type OldDisposal } from './fixedAssetCatchUp';
import { proofOf } from './fixedAssetProceeds';
import {
  DEP_KEY, FIXED_ASSET_SCRIPT, GL_KEY, accountDiffs, assetRows, dec, impactOf, loadOldDisposals, money, movedSince, orphanRows, periodsOf, restFingerprint, restLine, worse,
} from './fixedAssetRegister';
import type { ApprovedRow } from './repairApproval';
import { recordRepairItem } from './repairAudit';
import type { RepairRunContext, RepairStep, StepResult } from './repairBatch';
import { loadRegisterBaseline } from './repairImpact';
import { checkRepairJournal, postRepairJournal, repairDate, voidRepairJournal, type RepairJournalLine } from './repairJournal';
import type { EffectiveLine } from './repairManifest';
import { assertRepairPeriodsOpen, periodStatusNoLock, type ImpactRow, type Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

const idOf = ({ row }: ApprovedRow, prefix: string): string[] => (row.key.startsWith(prefix) ? [row.key.slice(prefix.length)] : []);
const idsOf = (items: readonly ApprovedRow[], prefix: string): string[] => items.flatMap((i) => idOf(i, prefix)).sort();

/** Noon of the posting day a row was planned on, for reading it again under the locks. */
const plannedNow = ({ row }: ApprovedRow): Date => new Date(startOfBusinessDay(String(row.detail.posting_day ?? businessToday())).getTime() + 12 * 3_600_000);

/** What is left of an account as the ledger is now: the parts whose rows are still open are taken out again. */
async function restNow(tx: Tx, item: ApprovedRow, accountId: string, stillOpen: ReadonlySet<string>): Promise<Decimal> {
  const parts = String(item.row.detail.in_other_rows ?? '').split(' ').filter(Boolean).map((p) => p.split('='));
  const open = parts.filter(([key]) => stillOpen.has(key)).reduce((s, [, amount]) => s.plus(amount), new Decimal(0));
  const day = String(item.row.detail.posting_day);
  return ((await accountDiffs(tx, day)).get(accountId)?.difference ?? new Decimal(0)).minus(open);
}

/** Keys of the asset and depreciation findings that are still open. */
async function openKeys(tx: Tx): Promise<ReadonlySet<string>> {
  return new Set([
    ...(await loadOldDisposals(tx, {})).map((a) => `${ASSET_KEY}${a.id}`), ...(await findOrphanDepreciationJournals(tx)).map((o) => `${DEP_KEY}${o.journalId}`),
  ]);
}

async function current(tx: Tx, items: readonly ApprovedRow[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const assetIds = idsOf(items, ASSET_KEY);
  if (assetIds.length > 0) {
    const byKey = new Map(items.map((i) => [i.row.key, i]));
    const now = plannedNow(items.find((i) => i.row.key.startsWith(ASSET_KEY))!);
    const world = { now, today: await periodStatusNoLock(tx, [{ date: repairDate({ now }) }]) };
    const assets = await loadOldDisposals(tx, { id: { in: assetIds } });
    for (const { row } of await assetRows(tx, assets, (a) => answersOf(byKey.get(`${ASSET_KEY}${a.id}`)!.row), world)) found.set(row.key, row.fingerprint);
  }
  const journalIds = idsOf(items, DEP_KEY);
  if (journalIds.length > 0) {
    const now = plannedNow(items.find((i) => i.row.key.startsWith(DEP_KEY))!);
    for (const { row } of await orphanRows(tx, {}, now, journalIds)) found.set(row.key, row.fingerprint);
  }
  const rests = items.flatMap((item) => idOf(item, GL_KEY).map((accountId) => ({ item, accountId })));
  if (rests.length > 0) {
    const open = await openKeys(tx);
    for (const { item: i, accountId } of rests) {
      const counter = i.row.detail.counter === null ? null : String(i.row.detail.counter);
      found.set(i.row.key, restFingerprint(accountId, await restNow(tx, i, accountId, open), counter, i.row.originFiscalYear, i.row.fiscalYear));
    }
  }
  return found;
}

/**
 * Runs one row and refuses it when a register account it posts to ends further from the ledger than before.
 * Only those are locked by the posting: another user may buy an asset on a different account meanwhile.
 */
async function measured<T>(tx: Tx, item: ApprovedRow, now: Date, run: () => Promise<T>): Promise<T> {
  const { key, impact = [], detail } = item.row;
  const touched = new Set(impact.map((i) => i.key));
  const counter = key.startsWith(GL_KEY) ? chosenCounter(item) ?? String(detail.counter) : null;
  const day = businessToday(now);
  const before = await accountDiffs(tx, day);
  const result = await run();
  for (const { accountId, accountNumber, difference } of (await accountDiffs(tx, day)).values()) {
    if (!touched.has(accountId) && accountNumber !== counter) continue;
    const was = before.get(accountId)?.difference ?? new Decimal(0);
    if (difference.abs().greaterThan(was.abs().plus('0.01'))) {
      throw new Error(`${key} would move account ${accountNumber} away from the register: ${was.toFixed(2)} -> ${difference.toFixed(2)}`);
    }
  }
  return result;
}

const loadAsset = (tx: Tx, id: string): Promise<OldDisposal> => tx.fixedAsset.findUniqueOrThrow({ where: { id }, include: OLD_DISPOSAL_INCLUDE });

/** The columns a catch-up changes, for the audit row; its undo gives back the disposal only. */
function assetBefore(asset: OldDisposal): Record<string, unknown> {
  const { status, disposalDate, disposalAmount, acquisitionSource, acquisitionJournalEntryId, openingAccumulated, openingAsOf, accumulatedDepreciation, bookValue, fiscalYearId } = asset;
  return {
    status, disposalDate, disposalAmount, acquisitionSource, acquisitionJournalEntryId, openingAccumulated, openingAsOf, accumulatedDepreciation, bookValue, fiscalYearId,
    unpostedMonths: asset.depreciationEntries.filter((e) => !e.isPosted).map((e) => ({ seq: e.seq, period: businessDay(e.periodDate).slice(0, 7), amount: e.amount.toFixed(2) })),
  };
}

/** The facts an undo compares: the disposal as the run left it, and its journal in force. */
async function disposalNow(tx: Tx, id: string): Promise<unknown> {
  return tx.fixedAsset.findUnique({
    where: { id }, select: { status: true, disposalDate: true, disposalAmount: true, disposalJournalEntryId: true, disposalJournalEntry: { select: { status: true } } },
  });
}

async function applyCatchUp(tx: Tx, { row }: ApprovedRow, assetId: string, ctx: RepairRunContext): Promise<StepResult> {
  const { now, operatorId: actorId } = ctx;
  const asset = await loadAsset(tx, assetId);
  const answers = answersOf(row);
  const plan = await planCatchUp(tx, asset, answers, now);
  if (plan instanceof NotReady) throw new Error(`${row.key}: ${plan.message}`);
  const moved = movedSince(row, plan);
  if (moved) throw new Error(`${row.key}: ${moved}`);

  if (plan.confirm) await confirmLegacyAssetInTx(tx, assetId, plan.confirm, actorId, { allowDisposed: true, now });
  for (const { counter, entryIds } of plan.arrears) {
    await postDepreciationArrearsInTx(tx, { assetId, entryIds, counter, actorId, now, allowDisposed: true, confirmNotInOpening: true, reason: 'pelepasan susulan data lama' });
  }
  const done = await disposeFixedAssetInTx(tx, {
    assetId, disposalDate: plan.disposedOn, kind: plan.kind, proceeds: plan.proceeds, proceedsAccountId: plan.proceedsAccountId,
    notes: `Pelepasan susulan data lama (${ctx.approvalRef})${answers.bank_proof ? `, bukti ${answers.bank_proof}` : ''}`, disposalProof: proofOf(answers, plan.booked),
    acknowledgeUnposted: answers.acknowledge_unposted === 'yes', actorId, now,
    catchUp: { journalDate: plan.posting.day, gainLossAccountId: plan.gainLossAccountId, proceedsBookedTo: plan.proceedsBookedTo },
  });
  const [approved, posted] = [plan, done].map((f) => [f.cost, f.accumulated, f.gainLoss].map((v) => v.toFixed(2)).join(' / '));
  if (approved !== posted) throw new Error(`${row.key}: the services arrived at cost / accumulated / gain ${posted}, the approved plan at ${approved}`);

  const wasPosted = new Set(asset.depreciationEntries.filter((e) => e.isPosted).map((e) => e.id));
  const depreciation = (await loadAsset(tx, assetId)).depreciationEntries.flatMap((e) => (e.journalEntryId && !wasPosted.has(e.id) ? [e.journalEntryId] : []));
  const { disposalDate, disposalAmount } = asset;
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: 'fixed-assets', entityId: assetId, before: assetBefore(asset), after: await disposalNow(tx, assetId),
    undo: depreciation.length > 0 ? null : {
      kind: 'restore-disposal', disposalDate: disposalDate && businessDay(disposalDate), disposalAmount: disposalAmount?.toFixed(2) ?? null,
    },
  });
  return { journalIds: [...depreciation, done.journalEntryId] };
}

const trailOf = (ctx: Pick<RepairRunContext, 'operatorId' | 'approvalRef'>, what: string) =>
  cancelTrail(ctx.operatorId, `${what} (${FIXED_ASSET_SCRIPT}, ${ctx.approvalRef})`);

async function applyVoid(tx: Tx, { row }: ApprovedRow, journalId: string, ctx: RepairRunContext): Promise<StepResult> {
  const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId }, include: { items: true } });
  await assertRepairPeriodsOpen(tx, await periodsOf(tx, journal));
  await voidJournalInTx(tx, journal, 'jurnal', trailOf(ctx, 'Perbaikan data lama: penyusutan dobel'));
  await recordRepairItem(tx, ctx, {
    action: row.action, entityType: 'JournalEntry', entityId: journalId, before: { status: journal.status, entryNumber: journal.entryNumber }, after: { status: 'Cancelled' }, undo: null,
  });
  return { journalIds: [journalId] };
}

/** The counter account the accountant named for a `GL-` row, in the decision or in the column `counter`; null = the proposed one. */
function chosenCounter({ row, decision, counter }: ApprovedRow): string | null {
  const named = decision.startsWith('counter:') ? decision.slice('counter:'.length) : null;
  if (named !== null && counter !== '' && named !== counter) throw new Error(`${row.key}: the decision names the counter account ${named}, the column counter ${counter}`);
  return named ?? (counter || null);
}

/** An asset or depreciation row has no counter account to choose; a filled column must not pass unnoticed. */
function refuseCounter({ row, counter }: ApprovedRow): void {
  if (counter !== '' && !row.key.startsWith(GL_KEY)) throw new Error(`${row.key}: only the ${GL_KEY} rows take a counter account`);
}

/**
 * A depreciation journal the accountant leaves as it is, or an old disposal without anything to journal: the
 * decision is all that is written (settledOrphans and settledDisposals read it).
 */
const isAccepted = ({ row, decision }: ApprovedRow): boolean => !row.key.startsWith(GL_KEY) && decision === 'accept';

/** Journals that received the money of the sales, by number: held until the end of the batch, so they cannot be cancelled meanwhile. */
const receiptsOf = (items: readonly ApprovedRow[]): string[] => items.flatMap((item) => {
  const receipt = item.row.key.startsWith(ASSET_KEY) ? bookedAnswer(answersOf(item.row).proceeds) : null;
  return receipt ? [receipt.journal] : [];
});

/** The journal of a `GL-` row under its decision. */
async function restJournal(tx: Tx, item: ApprovedRow, accountId: string, now: Date) {
  const { row } = item;
  const chosen = chosenCounter(item);
  const number = chosen ?? String(row.detail.counter);
  const [account, counter] = await Promise.all([
    tx.account.findUniqueOrThrow({ where: { id: accountId } }), tx.account.findUnique({ where: { accountNumber: number } }),
  ]);
  if (!counter) throw new Error(`${row.key}: there is no account ${number}`);
  const year = row.originFiscalYear ? await tx.fiscalYear.findUnique({ where: { name: row.originFiscalYear }, select: { id: true } }) : null;
  const own = restLine(accountId, account.rootType, dec(row.amount ?? 0));
  const input = {
    lines: [own, { accountId: counter.id, debit: own.credit, credit: own.debit }], allowRegister: true, plCounterApproved: chosen !== null, now,
    origin: year ? { fiscalYearId: year.id, closed: row.originClosed } : undefined,
  };
  const refusal = await checkRepairJournal(tx, input);
  if (refusal) throw new Error(`${row.key}: ${refusal.message}`);
  return { account, input };
}

async function applyRest(tx: Tx, item: ApprovedRow, accountId: string, ctx: RepairRunContext): Promise<StepResult> {
  const { account, input } = await restJournal(tx, item, accountId, ctx.now);
  const { journalId, entryNumber, created } = await postRepairJournal(tx, ctx, {
    ...input, kind: 'register', id: `${accountId}-${businessToday(ctx.now)}`, createdBy: ctx.operatorId,
    narration: `penyesuaian akun ${account.accountNumber} ${account.name} ke register aset tetap (${ctx.approvalRef})`,
  });
  if (!created) throw new Error(`${item.row.key}: ${entryNumber} adjusted this account today already`);
  // The posting holds the account row now, as a registration does: what came in since the plan was read shows here.
  const left = await restNow(tx, item, accountId, await openKeys(tx));
  if (!left.isZero()) throw new Error(`${item.row.key}: the difference changed while the run was writing, ${left.toFixed(2)} would be left; make a new dry run`);
  await recordRepairItem(tx, ctx, {
    action: item.row.action, entityType: 'JournalEntry', entityId: journalId, before: null, after: { status: 'Submitted' }, undo: { kind: 'void-journal' },
  });
  return { journalIds: [journalId] };
}

export const fixedAssetRegisterStep: RepairStep = {
  ledger: true,
  // Asset rows, then journals; the services take fiscal years, numbers and accounts after them.
  lock: async (tx, items) => {
    await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ANY(${idsOf(items, ASSET_KEY)}::text[]) ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`
      SELECT id FROM journal_entries WHERE id = ANY(${idsOf(items, DEP_KEY)}::text[]) OR entry_number = ANY(${receiptsOf(items)}::text[]) ORDER BY id FOR UPDATE`;
  },
  current,
  journalIds: (item) => idOf(item, DEP_KEY),
  apply: (tx, item, ctx) => measured(tx, item, ctx.now, async () => {
    refuseCounter(item);
    if (isAccepted(item)) return {};
    const [assetId] = idOf(item, ASSET_KEY);
    if (assetId) return applyCatchUp(tx, item, assetId, ctx);
    const [journalId] = idOf(item, DEP_KEY);
    return journalId ? applyVoid(tx, item, journalId, ctx) : applyRest(tx, item, idOf(item, GL_KEY)[0], ctx);
  }),
};

/** The journal lines a row posts, for the effective CSV; a void shows its journal reversed. */
export async function previewFixedAssetRow(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<EffectiveLine[]> {
  refuseCounter(item);
  if (isAccepted(item)) return [];
  const today = (await fiscalYearOn(tx, repairDate({ now })))?.name ?? '';
  const [assetId] = idOf(item, ASSET_KEY);
  const [journalId] = idOf(item, DEP_KEY);
  let lines: (RepairJournalLine & { fiscalYear: string })[];
  if (assetId) {
    const plan = await planCatchUp(tx, await loadAsset(tx, assetId), answersOf(item.row), now);
    if (plan instanceof NotReady) throw new Error(`${item.row.key}: ${plan.message}`);
    lines = plan.lines;
  } else if (journalId) {
    const { items } = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalId }, include: { items: true } });
    lines = items.map((i) => ({ accountId: i.accountId, debit: i.credit.toFixed(2), credit: i.debit.toFixed(2), fiscalYear: item.row.fiscalYear ?? '' }));
  } else {
    lines = (await restJournal(tx, item, idOf(item, GL_KEY)[0], now)).input.lines.map((l) => ({ ...l, fiscalYear: today }));
  }
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: lines.map((l) => l.accountId) } } })).map((a) => [a.id, a]));
  return lines.map(({ accountId, debit, credit, fiscalYear }) => {
    const a = accounts.get(accountId)!;
    return { accountNumber: a.accountNumber, accountName: a.name, rootType: a.rootType as RootType, debit: money(debit ?? 0), credit: money(credit ?? 0), fiscalYear };
  });
}

/** Impact of an approved row; the counter an accountant names for a `GL-` row may be a register account itself. */
export async function fixedAssetImpact(tx: Tx, item: ApprovedRow, { now }: { now: Date }): Promise<ImpactRow[]> {
  const [accountId] = idOf(item, GL_KEY);
  if (isAccepted(item)) return [];
  if (!accountId) return item.row.impact ?? [];
  const { lines } = (await restJournal(tx, item, accountId, now)).input;
  const impact = impactOf(await loadRegisterBaseline(tx, [{ lines }], { now }), lines);
  if (worse(impact)) throw new Error(`${item.row.key}: this counter account would move away from its own register`);
  return impact;
}

const journalOf = (tx: Tx, id: string) => tx.journalEntry.findUniqueOrThrow({ where: { id }, select: { id: true, date: true, fiscalYearId: true } });
const undoTrail = (ctx: Parameters<typeof trailOf>[0]) => trailOf(ctx, 'Undo perbaikan data lama');

/** The confirmation of the asset stays: it posted nothing, and a new catch-up starts from it. */
export const fixedAssetRegisterUndo: UndoHandlers = {
  'restore-disposal': {
    periods: async (tx, { after }) => periodsOf(tx, await journalOf(tx, (after as { disposalJournalEntryId: string }).disposalJournalEntryId)),
    lock: async (tx, items) => {
      await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ANY(${items.map((i) => i.entityId)}::text[]) ORDER BY id FOR UPDATE`;
    },
    current: (tx, { entityId }) => disposalNow(tx, entityId),
    undo: async (tx, { entityId, undo }, ctx) => {
      const { disposalDate, disposalAmount } = undo as unknown as { disposalDate: string | null; disposalAmount: string | null };
      await cancelDisposalInTx(tx, entityId, undoTrail(ctx), { restoreTo: { disposalDate, disposalAmount } });
    },
    kept: async (tx, { entityId, before }) => {
      const { acquisitionSource } = await tx.fixedAsset.findUniqueOrThrow({ where: { id: entityId }, select: { acquisitionSource: true } });
      return acquisitionSource === (before as { acquisitionSource: string }).acquisitionSource ? null
        : `the asset stays confirmed as ${acquisitionSource}, with its opening accumulated depreciation and the amounts of its unposted months (nothing was posted for it)`;
    },
  },
  'void-journal': {
    periods: async (tx, { entityId }) => periodsOf(tx, await journalOf(tx, entityId)),
    current: (tx, { entityId }) => tx.journalEntry.findUnique({ where: { id: entityId }, select: { status: true } }),
    undo: async (tx, { entityId }, ctx) => { await voidRepairJournal(tx, entityId, undoTrail(ctx)); },
  },
};
