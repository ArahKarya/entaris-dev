// Files of a repair dry run (plan step 11 §2.2): the CSV the accountant reads, the manifest an apply
// is checked against, and the effective CSV of the dry run with decisions.

import { closeSync, openSync, writeSync } from 'node:fs';
import { Prisma, type RootType } from '@prisma/client';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { csvCell } from '../../utils/csv';
import type { ApprovedRow } from './repairApproval';
import { worsens } from './repairImpact';
import { approvalRows, type ImpactRow, type RepairPlan, type RepairPlanRow, type Tx } from './repairPlan';

/** An approved dry run may be applied for 72 hours (question #15). */
export const MANIFEST_TTL_MS = 72 * 3_600_000;

/** The database a manifest belongs to. Host and port decide only when neither side could read systemIdentifier. */
export interface InstanceIdentity {
  systemIdentifier: string | null;
  host: string;
  port: number;
  database: string;
  databaseOid: string;
}

export interface RepairManifest {
  script: string;
  version: number;
  instance: InstanceIdentity;
  /** Script-specific flags the plan was made with (e.g. phase); the apply must repeat them. */
  options: Record<string, string>;
  planHash: string;
  /** key -> approvalEntry of the rows an approval covers. */
  rows: Record<string, string>;
  /** Null while the plan has rows to decide and the dry run had no --decisions. */
  approvalHash: string | null;
  /** Earlier runs of the same plan and decisions; part of approvalHash (approvalHashOf). */
  attempt: number;
  createdAt: string;
  expiresAt: string;
  operator: string | null;
}

/** One line of the journal a row would post, for the effective CSV. */
export interface EffectiveLine {
  accountNumber: string;
  accountName: string;
  rootType: RootType;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  party?: string | null;
  fiscalYear: string;
}

/** Last columns of a plan row in the CSV. */
export interface RowMark {
  decision?: string;
  applied?: string;
  runId?: string;
  approvedBy?: string;
}

/** Host, port and database of DATABASE_URL; never the user or the password. */
export function databaseTarget(databaseUrl: string = process.env.DATABASE_URL ?? ''): Pick<InstanceIdentity, 'host' | 'port' | 'database'> {
  if (!databaseUrl) throw new Error('DATABASE_URL is not set.');
  const url = new URL(databaseUrl);
  return {
    host: url.searchParams.get('host') ?? url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
  };
}

export async function readInstance(tx: Tx, databaseUrl?: string): Promise<InstanceIdentity> {
  const [db] = await tx.$queryRaw<{ database: string; oid: string; readable: boolean }[]>`
    SELECT datname AS database, oid::text AS oid, has_function_privilege('pg_control_system()', 'EXECUTE') AS readable
      FROM pg_database WHERE datname = current_database()`;
  const [control] = db.readable
    ? await tx.$queryRaw<{ id: string }[]>`SELECT system_identifier::text AS id FROM pg_control_system()`
    : [];
  const { host, port } = databaseTarget(databaseUrl);
  return { systemIdentifier: control?.id ?? null, host, port, database: db.database, databaseOid: db.oid };
}

/** Same database of the same cluster. A restored copy has another OID even under the same name. */
export function sameInstance(a: InstanceIdentity, b: InstanceIdentity): boolean {
  const sameServer = a.systemIdentifier !== null || b.systemIdentifier !== null
    ? a.systemIdentifier === b.systemIdentifier
    : a.host === b.host && a.port === b.port;
  return sameServer && a.database === b.database && a.databaseOid === b.databaseOid;
}

export function buildManifest(
  plan: RepairPlan,
  input: Pick<RepairManifest, 'instance' | 'options' | 'approvalHash' | 'attempt' | 'operator'> & { now: Date },
): RepairManifest {
  const { now, ...rest } = input;
  return {
    script: plan.script,
    version: plan.version,
    ...rest,
    planHash: plan.planHash,
    rows: approvalRows(plan),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + MANIFEST_TTL_MS).toISOString(),
  };
}

const manifestSchema = z.object({
  script: z.string(),
  version: z.number().int(),
  instance: z.object({
    systemIdentifier: z.string().nullable(), host: z.string(), port: z.number(), database: z.string(), databaseOid: z.string(),
  }),
  options: z.record(z.string(), z.string()),
  planHash: z.string(),
  rows: z.record(z.string(), z.string()),
  approvalHash: z.string().nullable(),
  attempt: z.number().int().min(0),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  operator: z.string().nullable(),
});

export function parseManifest(text: string): RepairManifest {
  return manifestSchema.parse(JSON.parse(text));
}

const ROWS_PER_WRITE = 500;

/** Writes a CSV in chunks. Refuses an existing file unless `overwrite`: it may hold the accountant's decisions. */
export function writeCsv(file: string, header: readonly string[], rows: Iterable<readonly unknown[]>, overwrite = false): void {
  const fd = openSync(file, overwrite ? 'w' : 'wx');
  try {
    let lines = [header.join(',')];
    for (const row of rows) {
      lines.push(row.map(csvCell).join(','));
      if (lines.length < ROWS_PER_WRITE) continue;
      writeSync(fd, `${lines.join('\n')}\n`);
      lines = [];
    }
    if (lines.length > 0) writeSync(fd, `${lines.join('\n')}\n`);
  } finally {
    closeSync(fd);
  }
}

function csvOptions(text: string) {
  const header = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  return { bom: true, skip_empty_lines: true, delimiter: header.includes(';') && !header.includes(',') ? ';' : ',' };
}

/** Column names of a CSV; empty for an empty file. */
export function csvColumns(text: string): string[] {
  const [header]: string[][] = parse(text, { ...csvOptions(text), to: 1 });
  return (header ?? []).map((c) => c.trim());
}

/** Reads a CSV saved by a spreadsheet: BOM, ';' of an Indonesian locale, and the apostrophe csvCell puts before = + - @. */
export function readCsv(text: string): Record<string, string>[] {
  const records: Record<string, string>[] = parse(text, { ...csvOptions(text), columns: true });
  return records.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim(), v.replace(/^'(?=[=+\-@\t\r])/, '')])));
}

export const PLAN_CSV_COLUMNS = [
  'script', 'cls', 'action', 'cause', 'key', 'document', 'date', 'fiscal_year', 'year_closed', 'origin_fy', 'origin_closed',
  'amount', 'accounts', 'party', 'impact', 'detail', 'decision', 'applied', 'run_id', 'approved_by',
] as const;

const yesNo = (v: boolean): string => (v ? 'yes' : 'no');
const impactText = (i: ImpactRow): string => `${i.role} ${i.label}: ${i.before.toFixed(2)} -> ${i.after.toFixed(2)}`;

function planCells(script: string, r: RepairPlanRow, mark: RowMark): unknown[] {
  const { document, date, accounts, party, ...rest } = r.detail;
  const choices = r.choices?.length ? { choices: r.choices.join('|') } : {};
  const detail = Object.entries({ ...rest, ...choices }).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join('; ');
  return [
    script, r.cls, r.action, r.cause, r.key, document, date, r.fiscalYear, yesNo(r.yearClosed), r.originFiscalYear, yesNo(r.originClosed),
    r.amount?.toFixed(2), accounts, party, (r.impact ?? []).map(impactText).join('; '), detail,
    mark.decision, mark.applied ?? 'no', mark.runId, mark.approvedBy,
  ];
}

/** Line of an approved row that has left the plan: its key and mark are all there is. */
function goneCells(script: string, key: string, mark: RowMark): unknown[] {
  const cells: Partial<Record<(typeof PLAN_CSV_COLUMNS)[number], string>> = {
    script, key, decision: mark.decision, applied: mark.applied, run_id: mark.runId, approved_by: mark.approvedBy,
  };
  return PLAN_CSV_COLUMNS.map((column) => cells[column]);
}

/**
 * The plan as the accountant reads it. `marks` fills decision, applied, run_id and approved_by per key;
 * a mark whose row is not in the plan gets a line of its own at the end.
 */
export function writePlanCsv(file: string, plan: RepairPlan, marks: ReadonlyMap<string, RowMark>, overwrite = false): void {
  const planned = new Set(plan.rows.map((r) => r.key));
  writeCsv(file, PLAN_CSV_COLUMNS, [
    ...plan.rows.map((r) => planCells(plan.script, r, marks.get(r.key) ?? {})),
    ...[...marks].filter(([key]) => !planned.has(key)).map(([key, mark]) => goneCells(plan.script, key, mark)),
  ], overwrite);
}

const EFFECTIVE_COLUMNS = [
  'section', 'key', 'decision', 'counter', 'fiscal_year', 'account_number', 'account_name', 'party', 'debit', 'credit', 'before', 'after',
] as const;

const sum = (values: readonly Prisma.Decimal[]): Prisma.Decimal => values.reduce((s, v) => s.plus(v), new Prisma.Decimal(0));

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return [...groups.keys()].sort().map((k) => groups.get(k) ?? []);
}

type EffectiveCells = Partial<Record<(typeof EFFECTIVE_COLUMNS)[number], string | null>>;

/** Debit and credit of a group of lines; `before`/`after` stay free for the difference columns. */
function totals(lines: readonly EffectiveLine[]): { debit: string; credit: string; net: string } {
  const [debit, credit] = [sum(lines.map((l) => l.debit)), sum(lines.map((l) => l.credit))];
  return { debit: debit.toFixed(2), credit: credit.toFixed(2), net: credit.minus(debit).toFixed(2) };
}

function journalCells(item: ApprovedRow, line: EffectiveLine | null): EffectiveCells {
  const base = { section: 'journal', key: item.row.key, decision: item.decision, counter: item.counter };
  if (!line) return base;
  return {
    ...base, fiscal_year: line.fiscalYear, account_number: line.accountNumber, account_name: line.accountName,
    party: line.party ?? null, debit: line.debit.toFixed(2), credit: line.credit.toFixed(2),
  };
}

/** An approved row with what its decision posts, and its impact when that depends on the decision. */
export interface EffectiveRow {
  item: ApprovedRow;
  lines: readonly EffectiveLine[];
  impact?: readonly ImpactRow[];
}

const impactId = (i: ImpactRow): string => `${i.scope} ${i.role} ${i.key}`;

/** Impact under the decision; a planned party or account the decision does not touch keeps its difference. */
function impactOf({ item, impact }: EffectiveRow): ImpactRow[] {
  const planned = item.row.impact ?? [];
  if (!impact) return planned;
  const touched = new Set(impact.map(impactId));
  return [...impact, ...planned.filter((i) => !touched.has(impactId(i))).map((i) => ({ ...i, after: i.before }))];
}

function impactCells(group: readonly ImpactRow[]): EffectiveCells {
  const { scope, role, label, before } = group[0];
  const after = before.plus(sum(group.map((i) => i.after.minus(i.before))));
  return { section: scope, key: role, [scope === 'party' ? 'party' : 'account_name']: label, before: before.toFixed(2), after: after.toFixed(2) };
}

export interface WidenedDifference extends ImpactRow {
  /** Rows that move it. */
  keys: readonly string[];
}

/** Differences that all rows together leave wider than they are: an opposite error of the party or register is still to be repaired. */
export function widenedDifferences(rows: readonly EffectiveRow[]): WidenedDifference[] {
  return groupBy(rows.flatMap((r) => impactOf(r).map((impact) => ({ impact, key: r.item.row.key }))), ({ impact }) => impactId(impact)).flatMap((group) => {
    const { before } = group[0].impact;
    const after = before.plus(sum(group.map(({ impact }) => impact.after.minus(impact.before))));
    const keys = group.filter(({ impact }) => !impact.after.eq(impact.before)).map(({ key }) => key);
    const total = { ...group[0].impact, after, keys };
    return worsens([total]) ? [total] : [];
  });
}

/**
 * What the approved decisions lead to: section `journal` per row, then `account` totals, `profit-loss`
 * per fiscal year (`after` = credit - debit of revenue and expense), the difference per `party` and
 * `register` account before and after all rows together, and `widened` for each of those that ends wider.
 */
export function writeEffectiveCsv(file: string, rows: readonly EffectiveRow[]): void {
  const lines = rows.flatMap((r) => r.lines);
  const result = lines.filter((l) => l.rootType === 'REVENUE' || l.rootType === 'EXPENSE');
  const cells: EffectiveCells[] = [
    ...rows.flatMap((r) => (r.lines.length > 0 ? r.lines.map((l) => journalCells(r.item, l)) : [journalCells(r.item, null)])),
    ...groupBy(lines, (l) => l.accountNumber).map((g) => {
      const { debit, credit } = totals(g);
      return { section: 'account', account_number: g[0].accountNumber, account_name: g[0].accountName, debit, credit };
    }),
    ...groupBy(result, (l) => l.fiscalYear).map((g) => {
      const { debit, credit, net } = totals(g);
      return { section: 'profit-loss', fiscal_year: g[0].fiscalYear, debit, credit, after: net };
    }),
    ...groupBy(rows.flatMap(impactOf), impactId).map(impactCells),
    ...widenedDifferences(rows).map((w) => ({ ...impactCells([w]), section: 'widened', key: w.keys.join(' '), account_name: w.scope === 'party' ? w.role : `${w.role} ${w.label}` })),
  ];
  writeCsv(file, EFFECTIVE_COLUMNS, cells.map((c) => EFFECTIVE_COLUMNS.map((column) => c[column])));
}
