/**
 * Pure helpers for the fixed asset pages: CSV export / import (the export
 * columns double as the import template), depreciation-run month handling and
 * preview grouping. Unit-tested in fixed-asset-utils.test.ts.
 */
import { LOCALE, toNumber } from '@/lib/format';
import i18n from '@/i18n';
import { CLOSED_MONTHS_DECISIONS, isOneOf, type ClosedMonthsDecision } from './acquisition';
import type { FixedAssetRow } from './types';
import type { RoleAccounts } from './useRoleAccounts';

export const EXPORT_COLUMNS = [
  'asset_number',
  'name',
  'category',
  'description',
  'acquisition_date',
  'acquisition_cost',
  'useful_life_months',
  'salvage_value',
  'accumulated_depreciation',
  'book_value',
  'status',
  'asset_account',
  'depreciation_account',
  'accumulated_dep_account',
  'acquisition_source',
] as const;

export const IMPORT_REQUIRED_COLUMNS = [
  'name',
  'category',
  'acquisition_date',
  'acquisition_cost',
  'useful_life_months',
  'asset_account_id',
  'depreciation_account_id',
  'accumulated_dep_account_id',
] as const;

export const IMPORT_TEMPLATE_HEADER =
  'name,category,description,acquisition_date,acquisition_cost,useful_life_months,salvage_value,asset_account_id,depreciation_account_id,accumulated_dep_account_id,depreciation_method,opening_accumulated,remaining_months,closed_months';

export type DepreciationEntryState = 'posted' | 'overdue' | 'due' | 'future';

/** Where a schedule month stands on `today` (YYYY-MM-DD): a month can be posted from its first day on. */
export function depreciationEntryState(entry: { isPosted: boolean; periodDate: string }, today: string): DepreciationEntryState {
  if (entry.isPosted) return 'posted';
  const month = entry.periodDate.slice(0, 7);
  const current = today.slice(0, 7);
  if (month === current) return 'due';
  return month < current ? 'overdue' : 'future';
}

const BOM = '\uFEFF';

export function escapeCsv(value: unknown): string {
  const v = value == null ? '' : String(value);
  return v.includes(',') || v.includes('"') || v.includes('\n') ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Number and name; empty for an asset without depreciation, which has no depreciation accounts. */
export const accountText = (a: { accountNumber: string; name: string } | null) => (a ? `${a.accountNumber} ${a.name}` : '');
const num = (v: unknown) => toNumber(v as string | number | null) ?? 0;

/** CSV text (with BOM, for Excel) — same columns as the legacy export. */
export function toFixedAssetCsv(assets: readonly FixedAssetRow[]): string {
  const lines = [
    EXPORT_COLUMNS.join(','),
    ...assets.map((a) =>
      [
        a.assetNumber,
        a.name,
        a.category,
        a.description ?? '',
        a.acquisitionDate?.substring(0, 10) ?? '',
        num(a.acquisitionCost),
        a.usefulLifeMonths,
        num(a.salvageValue),
        num(a.accumulatedDepreciation),
        num(a.bookValue),
        a.status,
        accountText(a.assetAccount),
        accountText(a.depreciationAccount),
        accountText(a.accumulatedDepAccount),
        a.acquisitionSource,
      ]
        .map(escapeCsv)
        .join(','),
    ),
  ];
  return BOM + lines.join('\n');
}

/** Template with one sample row using real account ids when their roles are mapped. */
export function importTemplateCsv(roles: RoleAccounts): string {
  const asset = roles.asset[0]?.id ?? i18n.t('finance:fixedAssetUtils.template.assetAccount');
  const dep = roles.expense[0]?.id ?? i18n.t('finance:fixedAssetUtils.template.expenseAccount');
  const acc = roles.accumulated[0]?.id ?? i18n.t('finance:fixedAssetUtils.template.accumAccount');
  const sampleText = [
    i18n.t('finance:fixedAssetUtils.template.name'),
    i18n.t('finance:fixedAssetUtils.template.category'),
    i18n.t('finance:fixedAssetUtils.template.description'),
  ].map(escapeCsv);
  const sample = `${sampleText.join(',')},2026-01-15,50000000,96,0,${asset},${dep},${acc},straight_line,,,`;
  return `${BOM}${IMPORT_TEMPLATE_HEADER}\n${sample}`;
}

/** Splits one CSV line, honouring double quotes and "" escapes. */
export function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let buf = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuote && line[i + 1] === '"') {
        buf += '"';
        i++;
      } else inQuote = !inQuote;
    } else if (c === ',' && !inQuote) {
      cells.push(buf);
      buf = '';
    } else buf += c;
  }
  cells.push(buf);
  return cells.map((s) => s.trim());
}

/** Rows of a CSV file with a header: lower-case column names, blank lines dropped; null without a data row. */
export function readCsv(text: string): { columns: string[]; rows: Array<{ line: number; get: (column: string) => string }> } | null {
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return null;
  const columns = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const rows = lines.slice(1).map((line, i) => {
    const cells = splitCsvLine(line);
    return { line: i + 2, get: (column: string) => cells[columns.indexOf(column)] ?? '' };
  });
  return { columns, rows };
}

/**
 * An amount of a CSV cell; null when empty, NaN when it is not a plain number. "500.000" is refused: read as a
 * decimal point it would be 500.
 */
export function csvAmount(cell: string): number | null {
  if (cell === '') return null;
  return /^\d+(\.\d{1,2})?$/.test(cell) ? Number(cell) : NaN;
}

/** A whole number of months; null when empty, NaN when invalid. */
export const csvMonths = (cell: string): number | null => (cell === '' ? null : /^\d+$/.test(cell) ? Number(cell) : NaN);

export interface ParsedImportRow {
  name: string;
  category: string;
  description: string | null;
  acquisitionDate: string;
  acquisitionCost: number;
  usefulLifeMonths: number;
  salvageValue: number;
  assetAccountId: string;
  depreciationAccountId: string;
  accumulatedDepAccountId: string;
  depreciationMethod: 'straight_line' | 'none';
  /** null = not in the file. */
  openingAccumulated: number | null;
  remainingMonths: number | null;
  closedMonths: ClosedMonthsDecision | null;
  assetAccountLabel: string;
  error?: string;
}

export type ParseImportResult = { ok: true; rows: ParsedImportRow[] } | { ok: false; error: string };

/**
 * Parses an import CSV and validates each row. Files made before the opening and method columns existed stay
 * readable. The accounts must be mapped to their role, as the server requires.
 */
export function parseFixedAssetImport(text: string, roles: RoleAccounts): ParseImportResult {
  const csv = readCsv(text);
  if (!csv) return { ok: false, error: i18n.t('finance:fixedAssetUtils.import.empty') };
  const missing = IMPORT_REQUIRED_COLUMNS.filter((c) => !csv.columns.includes(c));
  if (missing.length > 0) return { ok: false, error: i18n.t('finance:fixedAssetUtils.import.missingColumns', { columns: missing.join(', ') }) };

  const rows = csv.rows.map(({ line, get }): ParsedImportRow => {
    const assetAccount = roles.asset.find((a) => a.id === get('asset_account_id'));
    const method = get('depreciation_method') || 'straight_line';
    const closedMonths = get('closed_months');
    const hasDepreciation = method !== 'none';
    const row: ParsedImportRow = {
      name: get('name'),
      category: get('category'),
      description: get('description') || null,
      acquisitionDate: get('acquisition_date'),
      acquisitionCost: csvAmount(get('acquisition_cost')) ?? NaN,
      usefulLifeMonths: hasDepreciation ? (csvMonths(get('useful_life_months')) ?? NaN) : 0,
      salvageValue: hasDepreciation ? (csvAmount(get('salvage_value')) ?? 0) : 0,
      assetAccountId: get('asset_account_id'),
      depreciationAccountId: hasDepreciation ? get('depreciation_account_id') : '',
      accumulatedDepAccountId: hasDepreciation ? get('accumulated_dep_account_id') : '',
      depreciationMethod: hasDepreciation ? 'straight_line' : 'none',
      openingAccumulated: csvAmount(get('opening_accumulated')),
      remainingMonths: csvMonths(get('remaining_months')),
      closedMonths: isOneOf(CLOSED_MONTHS_DECISIONS, closedMonths) ? closedMonths : null,
      assetAccountLabel: assetAccount ? `${assetAccount.accountNumber} ${assetAccount.name}` : '?',
    };
    const errs: string[] = [];
    const empty = (column: string) => errs.push(i18n.t('finance:fixedAssetUtils.import.emptyField', { column }));
    const invalid = (column: string) => errs.push(i18n.t('finance:fixedAssetUtils.import.invalidField', { column }));
    const unmapped = (column: string) => errs.push(i18n.t('finance:fixedAssetUtils.import.unmappedAccount', { column }));
    if (!row.name) empty('name');
    if (!row.category) empty('category');
    if (!row.acquisitionDate) empty('acquisition_date');
    if (!(row.acquisitionCost > 0)) invalid('acquisition_cost');
    if (!['straight_line', 'none'].includes(method)) invalid('depreciation_method');
    if (hasDepreciation && !(row.usefulLifeMonths > 0)) invalid('useful_life_months');
    if (Number.isNaN(row.salvageValue)) invalid('salvage_value');
    if (Number.isNaN(row.openingAccumulated)) invalid('opening_accumulated');
    if (Number.isNaN(row.remainingMonths)) invalid('remaining_months');
    if (closedMonths && !row.closedMonths) invalid('closed_months');
    if (!assetAccount) unmapped('asset_account_id');
    if (hasDepreciation && !roles.expense.some((a) => a.id === row.depreciationAccountId)) unmapped('depreciation_account_id');
    if (hasDepreciation && !roles.accumulated.some((a) => a.id === row.accumulatedDepAccountId)) unmapped('accumulated_dep_account_id');
    return errs.length > 0 ? { ...row, error: rowError(line, errs) } : row;
  });
  return { ok: true, rows };
}

export const rowError = (line: number, errors: readonly string[]): string =>
  i18n.t('finance:fixedAssetUtils.import.rowError', { line, errors: errors.join('; ') });

/** The rows as registered from `source`: an opening balance without its accumulated depreciation is an error, never 0. */
export function checkImportSource(rows: readonly ParsedImportRow[], source: string): ParsedImportRow[] {
  return rows.map((r, i) =>
    source === 'OPENING' && !r.error && r.depreciationMethod !== 'none' && r.openingAccumulated === null
      ? { ...r, error: rowError(i + 2, [i18n.t('finance:fixedAssetUtils.import.emptyField', { column: 'opening_accumulated' })]) }
      : r,
  );
}

/** Rows of POST /fixed-assets/import (preview-only fields and empty cells dropped). */
export function toImportPayload(rows: readonly ParsedImportRow[]) {
  return {
    assets: rows.map((r) => ({
      name: r.name,
      category: r.category,
      description: r.description,
      acquisitionDate: r.acquisitionDate,
      acquisitionCost: r.acquisitionCost,
      depreciationMethod: r.depreciationMethod,
      assetAccountId: r.assetAccountId,
      ...(r.depreciationMethod === 'none'
        ? {}
        : {
            usefulLifeMonths: r.usefulLifeMonths,
            salvageValue: r.salvageValue,
            depreciationAccountId: r.depreciationAccountId,
            accumulatedDepAccountId: r.accumulatedDepAccountId,
          }),
      ...(r.openingAccumulated === null ? {} : { openingAccumulated: r.openingAccumulated }),
      ...(r.remainingMonths === null ? {} : { remainingMonths: r.remainingMonths }),
      ...(r.closedMonths ? { closedMonths: r.closedMonths } : {}),
    })),
  };
}

/** Triggers a browser download of CSV text. */
export function downloadCsv(content: string, filename: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** "YYYY-MM" of the month before `now` (default period for posting depreciation). */
export function previousMonth(now: Date = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** "2026-09" → "September 2026" (unchanged when malformed). */
export function monthLabel(month: string): string {
  if (!MONTH_PATTERN.test(month)) return month;
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' });
}

/** Groups a depreciation preview by category: count and total per category. */
export function groupPreviewByCategory(
  items: readonly { category: string; amount: number }[],
): Array<{ category: string; count: number; total: number }> {
  const map = new Map<string, { count: number; total: number }>();
  for (const it of items) {
    const cur = map.get(it.category) ?? { count: 0, total: 0 };
    map.set(it.category, { count: cur.count + 1, total: cur.total + it.amount });
  }
  return [...map.entries()].map(([category, v]) => ({ category, ...v }));
}
