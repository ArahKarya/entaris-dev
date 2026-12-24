/**
 * What the audit trail kept of the controls agents changed, for the daily summary (airaDailySummary.ts).
 * One row can hold megabytes (the logos and every free text of the company settings, twice), and an agent
 * can write thousands of rows a day. So the database hands over only the fields the lines need
 * (airaControlText.ts), each cut, for a few rows at a time.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AUDIT_TEXT_MAX, type AuditValues } from './airaControlText';

/** A control call that went through. */
export interface AuditedCall {
  userId: string;
  tool: string;
  /** Its row in the call history. */
  callId?: string;
  /** The AIRA request a person approved. */
  approvalId?: string;
  start: Date;
  at: Date;
  /** Its audit row is not older than this. */
  since: Date;
}

const HOUR_MS = 3_600_000;
/** The route of a call whose answer was lost may go on this long after it. */
const LATE_MS = 5 * 60_000;
const BATCH = 50;
/** Values read per tool; the calls between its first and last ones are listed without theirs. */
const MAX_READ = 2_000;

interface AuditRef { id: string; userId: string; createdAt: Date; tool?: string; callId?: string; approvalId?: string; status?: number }

async function auditRefs(calls: readonly AuditedCall[]): Promise<AuditRef[]> {
  const from = calls.reduce((t, c) => Math.min(t, c.since.getTime()), Infinity);
  const to = calls.reduce((t, c) => Math.max(t, c.at.getTime()), 0);
  const rows = await prisma.auditLog.findMany({
    where: {
      via: 'mcp', userId: { in: [...new Set(calls.map((c) => c.userId))] },
      // An approved request stores its decision after its route ran.
      createdAt: { gte: new Date(from - HOUR_MS), lte: new Date(to + HOUR_MS) },
      OR: [...new Set(calls.map((c) => c.tool))].map((tool) => ({ viaMeta: { path: ['tool'], equals: tool } })),
    },
    select: { id: true, userId: true, createdAt: true, viaMeta: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map(({ viaMeta, ...r }) => ({ ...(viaMeta as Omit<AuditRef, 'id'> | null), ...r }))
    // Versions 4.2.x audited refused answers too, with their status.
    .filter((r) => !r.status || (r.status >= 200 && r.status < 300));
}

/** Audit row of each call: by its request or its own id; a row that names neither (from before this version) by person, tool and time. */
function matchAudits(calls: readonly AuditedCall[], refs: readonly AuditRef[]): Map<AuditedCall, string> {
  const byCall = new Map(refs.flatMap((r) => (r.callId ? [[r.callId, r.id] as const] : [])));
  const byRequest = new Map(refs.flatMap((r) => (r.approvalId ? [[r.approvalId, r.id] as const] : [])));
  const found = new Map<AuditedCall, string>();
  for (const c of calls) {
    const id = c.approvalId ? byRequest.get(c.approvalId) : byCall.get(c.callId ?? '');
    if (id) found.set(c, id);
  }
  const free = new Set(refs.filter((r) => !r.callId && !r.approvalId));
  const candidates = (c: AuditedCall, from: number, to: number) => [...free].filter((r) => r.userId === c.userId && r.tool === c.tool && r.createdAt.getTime() >= from && r.createdAt.getTime() <= to);
  const take = (pick: (c: AuditedCall) => AuditRef | undefined) => {
    for (const c of free.size ? calls.filter((x) => !x.approvalId && !found.has(x)) : []) {
      const row = pick(c);
      if (!row) continue;
      free.delete(row);
      found.set(c, row.id);
    }
  };
  // While it ran, the latest first: the row is written at the end. Older versions logged a call after it had run, so its start may be its end.
  take((c) => candidates(c, 2 * c.start.getTime() - c.at.getTime(), c.at.getTime()).pop());
  take((c) => candidates(c, c.at.getTime(), c.at.getTime() + LATE_MS)[0]);
  return found;
}

const LOGOS = ['logoUrl', 'logoUrlDark'];
const FIELDS = [
  ...LOGOS, 'companyName', 'address', 'phone', 'email', 'taxId', 'fiscalYearStartMonth', 'defaultLanguage', 'smallBalanceLimit',
  ...['sales', 'purchase'].flatMap((side) => ['bankAccounts', 'footerNote', 'showSignature', 'signatureLabels'].map((k) => `invoiceSettings.${side}.${k}`)),
  'bankName', 'bankAccountNo', 'bankAccountHolder',
  'lockDate', 'previousLockDate', 'changed', 'startDate', 'endDate',
  'id', 'documentType', 'minAmount', 'requiredRole', 'isActive',
  'balance', 'account.id', 'account.accountNumber', 'account.balance',
];
const textArray = (names: readonly string[]) => `ARRAY[${names.map((n) => `'${n}'`).join(',')}]::text[]`;
/** A hash in letters only, so it never reads as an account number. */
const HASH = "translate(md5(f.txt), '0123456789', 'ghijklmnop')";

/** FIELDS of one document by path: texts cut, a list of texts as one text, a logo as its hash. */
const fieldsOf = (doc: string) => `CASE WHEN jsonb_typeof(${doc}) = 'object' THEN COALESCE((
  SELECT jsonb_object_agg(p.name, CASE
      WHEN p.name = ANY(${textArray(LOGOS)}) THEN to_jsonb(${HASH})
      WHEN length(f.txt) > ${AUDIT_TEXT_MAX} THEN to_jsonb(left(f.txt, ${AUDIT_TEXT_MAX}) || ' ' || ${HASH})
      WHEN jsonb_typeof(v.val) = 'array' THEN to_jsonb(f.txt)
      ELSE v.val END)
    FROM unnest(${textArray(FIELDS)}) AS p(name),
      LATERAL (SELECT ${doc} #> string_to_array(p.name, '.') AS val OFFSET 0) v,
      LATERAL (SELECT CASE WHEN jsonb_typeof(v.val) = 'array' THEN array_to_string(ARRAY(SELECT jsonb_array_elements_text(v.val)), E'\\n') ELSE v.val #>> '{}' END AS txt OFFSET 0) f
   WHERE f.txt IS NOT NULL), '{}'::jsonb) END`;

/** The system accounts an answer lists. */
const accountsOf = (key: string) => `(SELECT jsonb_agg(jsonb_build_object('role', left(e->>'role', 60), 'accountNumber', left(e->>'accountNumber', 60), 'amount', left(e->>'amount', 40)))
  FROM (SELECT e FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.after->'${key}') = 'array' THEN d.after->'${key}' ELSE '[]'::jsonb END) e LIMIT 100) l)`;

/** `|| '{}'` with OFFSET 0 unpacks each stored document once, not once per field. */
const VALUES_SQL = Prisma.raw(`SELECT a.id, ${fieldsOf('d.before')} AS "before", ${fieldsOf('d.after')} AS "after", ${accountsOf('updated')} AS "updated", ${accountsOf('transfers')} AS "transfers"
  FROM audit_trail a, LATERAL (SELECT a.old_values || '{}'::jsonb AS before, a.new_values || '{}'::jsonb AS after OFFSET 0) d
 WHERE a.id = ANY(`);

type Rec = Record<string, unknown>;
const put = (into: Rec, [key, ...rest]: readonly string[], value: unknown): Rec => ({ ...into, [key]: rest.length ? put((into[key] ?? {}) as Rec, rest, value) : value });
/** `{ 'account.id': x }` as `{ account: { id: x } }`. */
const nested = (flat: Rec | null): Rec | null => flat && Object.entries(flat).reduce<Rec>((doc, [path, value]) => put(doc, path.split('.'), value), {});

async function readValues(ids: readonly string[]): Promise<Map<string, AuditValues>> {
  if (!ids.length) return new Map();
  const rows = await prisma.$queryRaw<{ id: string; before: Rec | null; after: Rec | null; updated: unknown; transfers: unknown }[]>`${VALUES_SQL}${ids})`;
  return new Map(rows.map((r) => [r.id, { oldValues: nested(r.before), newValues: { ...nested(r.after), updated: r.updated, transfers: r.transfers } }]));
}

/** The first and the last calls of a tool, when there are more than MAX_READ. */
function worthReading(calls: readonly AuditedCall[]): Set<AuditedCall> {
  const tools = [...new Set(calls.map((c) => c.tool))].map((tool) => calls.filter((c) => c.tool === tool));
  return new Set(tools.flatMap((same) => (same.length <= MAX_READ ? same : [...same.slice(0, MAX_READ / 2), ...same.slice(-MAX_READ / 2)])));
}

/** What `say` makes of each call and its audited values, in the order of `calls`; the values themselves are dropped batch by batch. */
export async function withAuditValues<C extends AuditedCall, R>(calls: readonly C[], say: (call: C, audit: AuditValues | undefined) => R[]): Promise<R[]> {
  if (!calls.length) return [];
  const idOf = matchAudits(calls, await auditRefs(calls));
  const wanted = worthReading(calls);
  const said: R[] = [];
  for (let i = 0; i < calls.length; i += BATCH) {
    const batch = calls.slice(i, i + BATCH);
    const values = await readValues(batch.flatMap((c) => (wanted.has(c) && idOf.has(c) ? [idOf.get(c)!] : [])));
    said.push(...batch.flatMap((c) => say(c, values.get(idOf.get(c) ?? ''))));
  }
  return said;
}
