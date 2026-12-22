// The one aging reconstruction (plan step 9 §2.3, E2-R18): what each party owed at the end of a
// business day, rebuilt from dated documents, and tied to the general ledger. The aging report, the
// dashboard widget, the daily report and the party book all read it from here (PR-9.A3); nothing
// else rebuilds an outstanding per date or ages a document.
//
// Customer side (PR-9.A1), per sales invoice dated up to asOf that is not Draft and not Cancelled
// NOW (open question #4: the void model takes a cancelled invoice's journal out of the ledger from
// its own date, so it never shows here either and the aging stays equal to the GL on any date):
//   grand total
//   − active payment allocations dated up to asOf (a refund's negative row reopens the invoice
//     from the refund's date, plan step 8 §2.6)
//   − active Customer deposit applications applied up to asOf
//   − the receivable part of active sales returns dated up to asOf (ar_reduced_amount, as posted)
//   − active receivable adjustments ("tutup sisa", ar_adjustments) dated up to asOf.
// Per party also:
//   - the opening receivable as of the date: what is left today plus what Receive payments took
//     from it after asOf (Opening* allocations, partyOpeningConsumption.ts), counted from the
//     cut-over day on and aged from it. The cut-over day is the opening service's one definition
//     (openingBalance.ts peekCutoverDate: the stored date, else the start of the earliest open
//     fiscal year), today when no fiscal year is open;
//   - the manual adjustment (partyAdjustments.ts: MANUAL / IMPORT / RECURRING journals with a
//     party on the receivable accounts) dated up to asOf;
//   - the difference: the party's balance on the receivable accounts in the GL (ledgerQueries
//     partyBalancesAsOf) less documents, opening and adjustment. It absorbs the history the tables
//     cannot rebuild (allocations deleted before PR-8.P2, refunds that cut a row in place: open
//     question #5), so the total always equals the GL. Ledger rows without a party form one row
//     with partyId null.
// Grouped per party id; the name is only a label. One SQL statement per component, no N+1.
//
// The one age rule: whole business days (WIB) from dueDate, or from the document date without
// one, to asOf; 0 or less is not yet due.
import { Prisma } from '@prisma/client';
import { businessDayOf, businessToday, daysBetween } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { FISCAL_YEAR_MISSING } from '../../utils/periodGuard';
import { partyBalancesAsOf, rangeBounds, type Day } from '../ledger/ledgerQueries';
import { ADJUSTMENT_SIGN, manualPartyAdjustmentSql } from '../ledger/partyAdjustments';
import { peekCutoverDate } from '../ledger/openingBalance';
import { OPENING_ALLOCATION_TYPE } from '../ledger/partyOpeningConsumption';
import { roleAccountIds } from '../ledger/partyRules';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;

const ZERO = new Prisma.Decimal(0);
const dec = (v: unknown): Decimal => new Prisma.Decimal(v == null ? 0 : String(v));

export type AgingSide = 'RECEIVABLE' | 'PAYABLE';

export const AGING_BUCKETS = ['current', 'd1to30', 'd31to60', 'd61to90', 'over90'] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];
export type AgingBuckets = Record<AgingBucket, Decimal>;

/** Not yet due (0 days or less), 1-30, 31-60, 61-90, over 90 days. */
export function agingBucketOf(ageDays: number): AgingBucket {
  if (ageDays <= 0) return 'current';
  if (ageDays <= 30) return 'd1to30';
  if (ageDays <= 60) return 'd31to60';
  if (ageDays <= 90) return 'd61to90';
  return 'over90';
}

export interface DocumentAge {
  /** The business day the age counts from: the due day, else the document day. */
  from: Day;
  days: number;
  bucket: AgingBucket;
}

/** Age of a business day `from` on `asOf`. */
export function ageFrom(asOf: Day, from: Day): DocumentAge {
  const days = daysBetween(from, asOf);
  return { from, days, bucket: agingBucketOf(days) };
}

/** The one age rule: business days from `dueDate ?? date` to asOf. */
export function documentAge(asOf: Day, doc: { date: Date; dueDate: Date | null }): DocumentAge {
  return ageFrom(asOf, businessDayOf(doc.dueDate ?? doc.date));
}

const emptyBuckets = (): AgingBuckets => ({ current: ZERO, d1to30: ZERO, d31to60: ZERO, d61to90: ZERO, over90: ZERO });

const addTo = (b: AgingBuckets, bucket: AgingBucket, amount: Decimal): AgingBuckets => ({ ...b, [bucket]: b[bucket].add(amount) });

const sumBuckets = (b: AgingBuckets): Decimal => AGING_BUCKETS.reduce((s, k) => s.add(b[k]), ZERO);

export interface AgingDocument {
  id: string;
  number: string;
  partyId: string;
  partyName: string;
  /** Business day of the document. */
  day: Day;
  dueDay: Day | null;
  age: DocumentAge;
  grandTotal: Decimal;
  /** Taken off the grand total up to asOf, each positive when it settles. */
  payments: Decimal;
  deposits: Decimal;
  returns: Decimal;
  adjustments: Decimal;
  /** Grand total less the four above. */
  outstanding: Decimal;
  /** The stored outstanding today: equal to `outstanding` when asOf is today (self-check). */
  storedOutstanding: Decimal;
}

export interface AgingOpening {
  partyId: string;
  partyName: string;
  amount: Decimal;
  /** The cut-over day the opening counts from and ages from. */
  day: Day;
}

export interface AgingPartyRow {
  /** null: ledger rows on the side's accounts without a party. */
  partyId: string | null;
  name: string | null;
  documents: AgingDocument[];
  /** Documents and the opening per age bucket. */
  buckets: AgingBuckets;
  documentsTotal: Decimal;
  opening: Decimal;
  openingDay: Day | null;
  adjustments: Decimal;
  /** gl − (documents + opening + adjustments). */
  difference: Decimal;
  gl: Decimal;
  /** Buckets + adjustments + difference; always equal to gl. */
  total: Decimal;
}

export interface AgingTotals {
  buckets: AgingBuckets;
  documents: Decimal;
  opening: Decimal;
  adjustments: Decimal;
  difference: Decimal;
  gl: Decimal;
}

export interface AgingReport {
  side: AgingSide;
  asOf: Day;
  parties: AgingPartyRow[];
  totals: AgingTotals;
}

export interface AgingInput {
  side: AgingSide;
  asOf: Day;
  documents: readonly AgingDocument[];
  openings: readonly AgingOpening[];
  /** Manual adjustment per party, signed by the side's normal balance. */
  adjustments: ReadonlyMap<string, Decimal>;
  /** GL balance per party (null = without a party), signed by the side's normal balance. */
  gl: ReadonlyMap<string | null, Decimal>;
  /** Labels for parties that only have GL rows or adjustments. */
  names: ReadonlyMap<string, string>;
}

interface PartyAcc {
  name: string | null;
  documents: AgingDocument[];
  buckets: AgingBuckets;
  opening: Decimal;
  openingDay: Day | null;
}

/** Parties named A-Z (then by id), the row without a party last. */
function compareRows(a: AgingPartyRow, b: AgingPartyRow): number {
  if (a.partyId === null || b.partyId === null) return a.partyId === null ? (b.partyId === null ? 0 : 1) : -1;
  return (a.name ?? '').localeCompare(b.name ?? '', 'id') || a.partyId.localeCompare(b.partyId);
}

/** Pure: per-party rows and totals from the components. A party with nothing on any component is left out. */
export function assembleAging(i: AgingInput): AgingReport {
  const acc = new Map<string | null, PartyAcc>();
  const get = (id: string | null, name: string | null): PartyAcc => {
    const found = acc.get(id);
    if (found) return found;
    const fresh: PartyAcc = { name, documents: [], buckets: emptyBuckets(), opening: ZERO, openingDay: null };
    acc.set(id, fresh);
    return fresh;
  };
  for (const d of i.documents) {
    const a = get(d.partyId, d.partyName);
    a.documents.push(d);
    a.buckets = addTo(a.buckets, d.age.bucket, d.outstanding);
  }
  for (const o of i.openings) {
    const a = get(o.partyId, o.partyName);
    a.buckets = addTo(a.buckets, ageFrom(i.asOf, o.day).bucket, o.amount);
    a.opening = a.opening.add(o.amount);
    a.openingDay = o.day;
  }
  for (const id of i.adjustments.keys()) get(id, i.names.get(id) ?? null);
  for (const id of i.gl.keys()) get(id, id === null ? null : i.names.get(id) ?? null);

  const parties: AgingPartyRow[] = [];
  for (const [partyId, a] of acc) {
    const documentsTotal = a.documents.reduce((s, d) => s.add(d.outstanding), ZERO);
    const adjustments = partyId === null ? ZERO : i.adjustments.get(partyId) ?? ZERO;
    const gl = i.gl.get(partyId) ?? ZERO;
    const difference = gl.sub(documentsTotal).sub(a.opening).sub(adjustments);
    const empty = a.documents.length === 0 && a.opening.isZero() && adjustments.isZero() && gl.isZero();
    if (empty) continue;
    parties.push({
      partyId, name: a.name, documents: a.documents, buckets: a.buckets, documentsTotal,
      opening: a.opening, openingDay: a.openingDay, adjustments, difference, gl,
      total: sumBuckets(a.buckets).add(adjustments).add(difference),
    });
  }
  parties.sort(compareRows);

  const totals = parties.reduce<AgingTotals>((t, p) => ({
    buckets: AGING_BUCKETS.reduce((b, k) => addTo(b, k, p.buckets[k]), t.buckets),
    documents: t.documents.add(p.documentsTotal),
    opening: t.opening.add(p.opening),
    adjustments: t.adjustments.add(p.adjustments),
    difference: t.difference.add(p.difference),
    gl: t.gl.add(p.gl),
  }), { buckets: emptyBuckets(), documents: ZERO, opening: ZERO, adjustments: ZERO, difference: ZERO, gl: ZERO });

  return { side: i.side, asOf: i.asOf, parties, totals };
}

export interface AgingScope {
  /** Only these parties; the row without a party is left out. Default every party. */
  partyIds?: readonly string[];
}

const partyFilter = (column: Prisma.Sql, scope: AgingScope): Prisma.Sql =>
  scope.partyIds ? Prisma.sql`AND ${column} IN (${Prisma.join([...scope.partyIds])})` : Prisma.empty;

/** Sales invoices with their settlements up to asOf (`lt` = start of the day after asOf). */
export function receivableDocumentsSql(asOf: Day, lt: Date, scope: AgingScope, includeSettled: boolean): Prisma.Sql {
  return Prisma.sql`
    WITH docs AS (
      SELECT si.id, si.invoice_number AS number, si.party_id AS "partyId", p.name AS "partyName",
             si.date, si.due_date AS "dueDate", si.grand_total, si.outstanding AS stored
        FROM sales_invoices si
        JOIN parties p ON p.id = si.party_id
       WHERE si.status NOT IN ('Draft', 'Cancelled') AND si.date < ${lt}
         ${partyFilter(Prisma.sql`si.party_id`, scope)}
    ),
    pay AS (
      SELECT pa.invoice_id AS id, SUM(pa.allocated_amount) AS amount
        FROM payment_allocations pa
       WHERE pa.is_cancelled = false AND pa.invoice_type = 'SalesInvoice' AND pa.allocation_date <= ${asOf}::date
         AND pa.invoice_id IN (SELECT id FROM docs)
       GROUP BY pa.invoice_id
    ),
    dep AS (
      SELECT cda.sales_invoice_id AS id, SUM(cda.applied_amount) AS amount
        FROM customer_deposit_applications cda
       WHERE cda.is_cancelled = false AND cda.applied_at < ${lt} AND cda.sales_invoice_id IN (SELECT id FROM docs)
       GROUP BY cda.sales_invoice_id
    ),
    ret AS (
      SELECT sr.sales_invoice_id AS id, SUM(sr.ar_reduced_amount) AS amount
        FROM sales_returns sr
       WHERE sr.status <> 'Cancelled' AND sr.date < ${lt} AND sr.sales_invoice_id IN (SELECT id FROM docs)
       GROUP BY sr.sales_invoice_id
    ),
    adj AS (
      SELECT aj.sales_invoice_id AS id, SUM(aj.amount) AS amount
        FROM ar_adjustments aj
       WHERE aj.status = 'Submitted' AND aj.date < ${lt} AND aj.sales_invoice_id IN (SELECT id FROM docs)
       GROUP BY aj.sales_invoice_id
    )
    SELECT x.* FROM (
      SELECT d.id, d.number, d."partyId", d."partyName", d.date, d."dueDate",
             d.grand_total::text AS "grandTotal", d.stored::text AS "storedOutstanding",
             COALESCE(pay.amount, 0)::text AS payments, COALESCE(dep.amount, 0)::text AS deposits,
             COALESCE(ret.amount, 0)::text AS returns, COALESCE(adj.amount, 0)::text AS adjustments,
             d.grand_total - COALESCE(pay.amount, 0) - COALESCE(dep.amount, 0)
               - COALESCE(ret.amount, 0) - COALESCE(adj.amount, 0) AS outstanding
        FROM docs d
        LEFT JOIN pay ON pay.id = d.id
        LEFT JOIN dep ON dep.id = d.id
        LEFT JOIN ret ON ret.id = d.id
        LEFT JOIN adj ON adj.id = d.id
    ) x
    WHERE ${includeSettled}::boolean OR x.outstanding <> 0
    ORDER BY x.date, x.number`;
}

/**
 * Opening receivable per Customer (or Both) as of the date: what is left today (the receivable
 * column plus the undirected rest, the arSubledgerCheck formula) plus what Receive payments took
 * from it after asOf.
 */
export function receivableOpeningsSql(asOf: Day, scope: AgingScope): Prisma.Sql {
  const types = [OPENING_ALLOCATION_TYPE.RECEIVABLE, OPENING_ALLOCATION_TYPE.UNASSIGNED];
  const amount = Prisma.sql`p.opening_outstanding - p.opening_payable + COALESCE(later.amount, 0)`;
  return Prisma.sql`
    SELECT p.id AS "partyId", p.name AS "partyName", (${amount})::text AS amount
      FROM parties p
      LEFT JOIN (
        SELECT pa.invoice_id, SUM(pa.allocated_amount) AS amount
          FROM payment_allocations pa
         WHERE pa.is_cancelled = false AND pa.allocation_date > ${asOf}::date
           AND pa.invoice_type IN (${Prisma.join(types)})
         GROUP BY pa.invoice_id
      ) later ON later.invoice_id = p.id
     WHERE p."partyType" IN ('Customer', 'Both') ${partyFilter(Prisma.sql`p.id`, scope)}
       AND ${amount} <> 0`;
}

interface DocumentRow {
  id: string;
  number: string;
  partyId: string;
  partyName: string;
  date: Date;
  dueDate: Date | null;
  grandTotal: string;
  storedOutstanding: string;
  payments: string;
  deposits: string;
  returns: string;
  adjustments: string;
  outstanding: unknown;
}

/**
 * The Customer's sales invoices as of the end of business day `asOf` with what was left on each.
 * Only the ones with something left (positive or not) unless `includeSettled`.
 */
export async function receivableDocumentsAsOf(
  tx: Tx,
  asOf: Day,
  opts: AgingScope & { includeSettled?: boolean } = {},
): Promise<AgingDocument[]> {
  const { lt } = rangeBounds({ end: asOf });
  if (opts.partyIds?.length === 0) return [];
  const rows = await tx.$queryRaw<DocumentRow[]>(receivableDocumentsSql(asOf, lt!, opts, !!opts.includeSettled));
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    partyId: r.partyId,
    partyName: r.partyName,
    day: businessDayOf(r.date),
    dueDay: r.dueDate ? businessDayOf(r.dueDate) : null,
    age: documentAge(asOf, r),
    grandTotal: dec(r.grandTotal),
    payments: dec(r.payments),
    deposits: dec(r.deposits),
    returns: dec(r.returns),
    adjustments: dec(r.adjustments),
    outstanding: dec(r.outstanding),
    storedOutstanding: dec(r.storedOutstanding),
  }));
}

/**
 * The cut-over day as the opening service reads it (stored, else the start of the earliest open
 * fiscal year); today when no fiscal year is open, so no earlier date carries an opening.
 */
async function cutoverDay(tx: Tx): Promise<Day> {
  try {
    return (await peekCutoverDate(tx)).day;
  } catch (e) {
    if (e instanceof BusinessError && e.code === FISCAL_YEAR_MISSING) return businessToday();
    throw e;
  }
}

async function receivableOpeningsAsOf(tx: Tx, asOf: Day, scope: AgingScope): Promise<AgingOpening[]> {
  const day = await cutoverDay(tx);
  if (day > asOf) return [];
  const rows = await tx.$queryRaw<Array<{ partyId: string; partyName: string; amount: string }>>(receivableOpeningsSql(asOf, scope));
  return rows.map((r) => ({ partyId: r.partyId, partyName: r.partyName, amount: dec(r.amount), day }));
}

async function partyNames(tx: Tx, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.party.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * Receivable aging at the end of business day `asOf`, per Customer, tied to the GL of the
 * receivable accounts (AR, including the accounts AR held before a remap). Invalid day:
 * REPORT_DAY_INVALID (ledgerQueries).
 */
export async function customerAgingAsOf(tx: Tx, asOf: Day, scope: AgingScope = {}): Promise<AgingReport> {
  const { lt } = rangeBounds({ end: asOf });
  const arIds = await roleAccountIds(tx, 'AR', { includeFormer: true });
  const documents = await receivableDocumentsAsOf(tx, asOf, scope);
  const openings = scope.partyIds?.length === 0 ? [] : await receivableOpeningsAsOf(tx, asOf, scope);
  const adjRows = await tx.$queryRaw<Array<{ party_id: string; amount: string }>>`
    SELECT a.party_id, a.amount::text AS amount
      FROM (${manualPartyAdjustmentSql(arIds, ADJUSTMENT_SIGN.AR, scope.partyIds, lt)}) a`;
  const adjustments = new Map(adjRows.map((r) => [r.party_id, dec(r.amount)]));
  const gl = await partyBalancesAsOf(tx, asOf, arIds, scope.partyIds ? { partyIds: scope.partyIds } : {});

  const named = new Set([...documents.map((d) => d.partyId), ...openings.map((o) => o.partyId)]);
  const unnamed = [...adjustments.keys(), ...gl.keys()].filter((id): id is string => id !== null && !named.has(id));
  const names = await partyNames(tx, [...new Set(unnamed)]);
  return assembleAging({ side: 'RECEIVABLE', asOf, documents, openings, adjustments, gl, names });
}
