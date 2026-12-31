// Accepting a difference of the year-close checks (rule 40): the only way a baseline goes up. By a Super Admin
// in person, with a memo and a reason per difference, for the amount they saw. Read by the close dialog too.

import { randomUUID } from 'node:crypto';
import { Prisma, type FiscalYear } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import './closeCheckPlugins';
import { BASELINE_REASON_MIN, baselineCaptureChecks, baselineKeysOf, closeCheckYear, runCloseCheck, skippedInCapture, type AcceptedDifference, type CloseCheckItem } from './fiscalYearClose';
import { BASELINE_ENTITY } from './repair/baselinePrune';
import { sha256 } from './repair/repairApproval';
import { canonicalJson } from './repair/repairPlan';
import { USER_SUPER_ADMIN_ONLY, isSuperAdminInPerson, type SessionActor } from './superAdminGuard';

type Tx = Prisma.TransactionClient;

/** Error code: a difference is not there (any more), has another amount, or needs no acceptance. */
export const BASELINE_CHANGED = 'BASELINE_CHANGED';
/** Error code: the baseline of a closed year stays as the year was closed with it. */
export const BASELINE_YEAR_CLOSED = 'BASELINE_YEAR_CLOSED';

export const BASELINE_REASON_MESSAGE = 'Alasan menerima selisih wajib diisi (minimal 10 karakter).';

/** `script` of the approval row an acceptance leaves in the history of the repairs. */
export const BASELINE_ACCEPT_SCRIPT = 'close-baseline';

export interface BaselineItem {
  checkId: string;
  key: string;
  kind: string;
  label: string;
  date?: string;
  amount: string;
  /** Passes the close with what was accepted before. */
  covered: boolean;
  accepted: AcceptedDifference | null;
}

export interface YearBaseline {
  fiscalYear: { id: string; name: string; isClosed: boolean };
  items: BaselineItem[];
}

export interface AcceptBaselineInput {
  fiscalYearId: string;
  actor: SessionActor;
  memoNumber: string;
  rows: readonly { checkId: string; key: string; amount: string; reason: string }[];
}

interface MeasuredItem extends BaselineItem {
  keys: readonly string[];
}

async function yearOf(tx: Tx, id: string): Promise<FiscalYear> {
  const year = await tx.fiscalYear.findUnique({ where: { id } });
  if (!year) throw new BusinessError('Tahun buku tidak ditemukan.', undefined, 404);
  return year;
}

const viewOf = (checkId: string, item: CloseCheckItem, keys: readonly string[]): MeasuredItem => ({
  checkId, key: item.key, kind: item.kind, label: item.label, ...(item.date ? { date: item.date } : {}), amount: item.amount ?? '0.00',
  covered: !!item.baselined, accepted: item.accepted ?? null, keys,
});

/** Every difference of the year that a baseline can cover, whole lists and not the page the checklist shows. */
async function measure(tx: Tx, year: FiscalYear): Promise<MeasuredItem[]> {
  const bounds = closeCheckYear(year);
  const out: MeasuredItem[] = [];
  for (const check of baselineCaptureChecks().filter((c) => !skippedInCapture(c, year))) {
    const found = await check.run(tx, bounds);
    const keys = new Map(found.items.map((i) => [i.key, baselineKeysOf(i)]));
    const { items } = await runCloseCheck(tx, { ...check, run: async () => found }, bounds, Infinity);
    out.push(...items.map((item) => viewOf(check.id, item, keys.get(item.key) ?? [item.key])));
  }
  return out;
}

export async function yearBaseline(tx: Tx, fiscalYearId: string): Promise<YearBaseline> {
  const year = await yearOf(tx, fiscalYearId);
  const items = (await measure(tx, year)).map(({ keys: _keys, ...item }) => item);
  return { fiscalYear: { id: year.id, name: year.name, isClosed: year.isClosed }, items };
}

/** The measured difference a row names, refused when it is not the one the Super Admin saw. */
function findRow(items: readonly MeasuredItem[], row: AcceptBaselineInput['rows'][number]): MeasuredItem {
  const item = items.find((i) => i.checkId === row.checkId && i.key === row.key);
  if (item && !item.covered && new Prisma.Decimal(item.amount).equals(row.amount)) return item;
  throw new BusinessError(`Selisih ${item?.label ?? row.key} sudah berubah atau tidak perlu diterima lagi. Muat ulang daftarnya.`, BASELINE_CHANGED, 409);
}

/** Stores one difference as accepted. An item of several accounts keeps their rows; its own row takes the rest. */
async function acceptItem(tx: Tx, item: MeasuredItem, facts: { fiscalYearId: string; userId: string; memoNumber: string; reason: string; runId: string }): Promise<void> {
  const { fiscalYearId, userId, memoNumber, reason, runId } = facts;
  const others = await tx.closeCheckBaseline.findMany({ where: { checkId: item.checkId, itemKey: { in: item.keys.filter((k) => k !== item.key) } } });
  const amount = others.reduce((left, r) => left.minus(r.amount), new Prisma.Decimal(item.amount));
  const where = { checkId_itemKey: { checkId: item.checkId, itemKey: item.key } };
  const before = await tx.closeCheckBaseline.findUnique({ where });
  const data = { fiscalYearId, amount, initialAmount: amount, reason, approvedById: userId, memoNumber, capturedAt: new Date(), loweredAt: null };
  await tx.closeCheckBaseline.upsert({ where, update: data, create: { checkId: item.checkId, itemKey: item.key, ...data } });
  await tx.auditLog.create({
    data: {
      userId, action: 'accept', entityType: BASELINE_ENTITY, entityId: `${item.checkId}/${item.key}`,
      oldValues: before ? { amount: before.amount.toFixed(2), reason: before.reason, memoNumber: before.memoNumber } : Prisma.DbNull,
      newValues: { amount: amount.toFixed(2), reason, memoNumber, fiscalYearId, runId },
    },
  });
}

/** The approval of an acceptance: given and used at once, so the history of the repairs shows it with its memo. */
async function recordApproval(tx: Tx, input: AcceptBaselineInput, items: readonly MeasuredItem[], runId: string): Promise<void> {
  const { fiscalYearId, actor, memoNumber, rows } = input;
  const planHash = sha256(canonicalJson([BASELINE_ACCEPT_SCRIPT, fiscalYearId, rows.map(canonicalJson).sort()]));
  const now = new Date();
  await tx.repairApproval.create({
    data: {
      script: BASELINE_ACCEPT_SCRIPT, action: 'run', planHash, approvalHash: planHash, rowCount: items.length, status: 'Used', runId, usedAt: now,
      totalAmount: items.reduce((sum, i) => sum.plus(new Prisma.Decimal(i.amount).abs()), new Prisma.Decimal(0)),
      summary: `${items.length} selisih diterima`, requestedBy: actor.userId, approvedBy: actor.userId, approvedAt: now, memoNumber,
      manifest: {
        rows: items.map((i, n) => ({ key: i.key, action: i.checkId, document: i.label, amount: i.amount, detail: rows[n].reason })), omitted: 0, accounts: [],
      },
    },
  });
}

/** Takes the named differences of an open year into the baseline, each at today's amount. */
export async function acceptBaselineInTx(tx: Tx, input: AcceptBaselineInput): Promise<YearBaseline> {
  const { fiscalYearId, actor, memoNumber, rows } = input;
  if (!(await isSuperAdminInPerson(actor, tx))) {
    throw new BusinessError('Hanya Super Admin sendiri yang dapat menerima selisih tutup buku.', USER_SUPER_ADMIN_ONLY, 403);
  }
  if (rows.some((r) => r.reason.trim().length < BASELINE_REASON_MIN)) throw new BusinessError(BASELINE_REASON_MESSAGE);
  // The close of the year waits for this, and the ratchet for the baseline rows.
  await tx.$queryRaw`SELECT id FROM fiscal_years WHERE id = ${fiscalYearId} FOR SHARE`;
  await tx.$queryRaw`SELECT item_key FROM close_check_baselines ORDER BY check_id, item_key FOR UPDATE`;
  const year = await yearOf(tx, fiscalYearId);
  if (year.isClosed) throw new BusinessError(`Tahun buku ${year.name} sudah ditutup; selisih yang diterima tidak berubah lagi.`, BASELINE_YEAR_CLOSED);

  const measured = await measure(tx, year);
  const items = rows.map((row) => findRow(measured, row));
  const runId = randomUUID();
  for (const [n, item] of items.entries()) {
    await acceptItem(tx, item, { fiscalYearId, userId: actor.userId, memoNumber, reason: rows[n].reason.trim(), runId });
  }
  await recordApproval(tx, input, items, runId);
  return yearBaseline(tx, fiscalYearId);
}
