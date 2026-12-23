/**
 * The work list of old assets as CSV (E8-R4): downloaded with their figures, filled in by the accountant, and
 * read back into POST /fixed-assets/confirm-legacy. A row without a source is not done yet and is skipped.
 */
import i18n from '@/i18n';
import api from '@/lib/api';
import { CLOSED_MONTHS_DECISIONS, CONFIRMATION_SOURCES, isOneOf, type ClosedMonthsDecision } from './acquisition';
import { csvAmount, csvMonths, escapeCsv, readCsv, rowError } from './fixed-asset-utils';
import type { FixedAssetRow } from './types';

const COLUMNS = [
  'asset_number', 'name', 'acquisition_date', 'acquisition_cost', 'posted_depreciation',
  'acquisition_source', 'opening_accumulated', 'remaining_months', 'journal_number', 'closed_months',
] as const;
const REQUIRED = ['asset_number', 'acquisition_source'] as const;
const BOM = '\uFEFF';

export function legacyWorkListCsv(assets: readonly FixedAssetRow[]): string {
  const rows = assets.map((a) =>
    [a.assetNumber, a.name, a.acquisitionDate.slice(0, 10), Number(a.acquisitionCost), Number(a.accumulatedDepreciation), '', '', '', '', ''].map(escapeCsv).join(','),
  );
  return BOM + [COLUMNS.join(','), ...rows].join('\n');
}

export interface LegacyConfirmationRow {
  line: number;
  assetNumber: string;
  assetId: string;
  name: string;
  source: (typeof CONFIRMATION_SOURCES)[number];
  openingAccumulated: number | null;
  remainingMonths: number | null;
  journalNumber: string;
  closedMonths: ClosedMonthsDecision | null;
  error?: string;
}

export type LegacyConfirmationFile = { ok: true; rows: LegacyConfirmationRow[]; skipped: number } | { ok: false; error: string };

export function parseLegacyConfirmation(text: string, assets: readonly FixedAssetRow[]): LegacyConfirmationFile {
  const csv = readCsv(text);
  if (!csv) return { ok: false, error: i18n.t('finance:fixedAssetUtils.import.empty') };
  const missing = REQUIRED.filter((c) => !csv.columns.includes(c));
  if (missing.length > 0) return { ok: false, error: i18n.t('finance:fixedAssetUtils.import.missingColumns', { columns: missing.join(', ') }) };

  const byNumber = new Map(assets.map((a) => [a.assetNumber, a]));
  const filled = csv.rows.filter((r) => r.get('acquisition_source') !== '');
  const numbers = filled.map((r) => r.get('asset_number'));
  const rows = filled.map(({ line, get }): LegacyConfirmationRow => {
    const [assetNumber, source, closedMonths] = [get('asset_number'), get('acquisition_source'), get('closed_months')];
    const asset = byNumber.get(assetNumber);
    const isOpening = source === 'OPENING';
    const noDepreciation = asset?.depreciationMethod === 'none';
    const row = {
      line,
      assetNumber,
      assetId: asset?.id ?? '',
      name: asset?.name ?? '',
      source: isOneOf(CONFIRMATION_SOURCES, source) ? source : CONFIRMATION_SOURCES[0],
      openingAccumulated: csvAmount(get('opening_accumulated')) ?? (isOpening && noDepreciation ? 0 : null),
      remainingMonths: csvMonths(get('remaining_months')),
      journalNumber: get('journal_number'),
      closedMonths: isOneOf(CLOSED_MONTHS_DECISIONS, closedMonths) ? closedMonths : null,
    };
    const problem = (key: 'emptyField' | 'invalidField' | 'notLegacy' | 'duplicateAsset', column: string) =>
      i18n.t(`finance:fixedAssetUtils.import.${key}`, { column });
    const errors = [
      !asset && problem('notLegacy', 'asset_number'),
      numbers.filter((n) => n === assetNumber).length > 1 && problem('duplicateAsset', 'asset_number'),
      !isOneOf(CONFIRMATION_SOURCES, source) && problem('invalidField', 'acquisition_source'),
      isOpening && row.openingAccumulated === null && problem('emptyField', 'opening_accumulated'),
      Number.isNaN(row.openingAccumulated) && problem('invalidField', 'opening_accumulated'),
      Number.isNaN(row.remainingMonths) && problem('invalidField', 'remaining_months'),
      source === 'LINK_JOURNAL' && !row.journalNumber && problem('emptyField', 'journal_number'),
      closedMonths !== '' && !row.closedMonths && problem('invalidField', 'closed_months'),
    ].filter((e) => e !== false);
    return errors.length > 0 ? { ...row, error: rowError(line, errors) } : row;
  });
  return { ok: true, rows, skipped: csv.rows.length - filled.length };
}

/** Requests sent at the same time while looking journals up. */
const LOOKUPS = 5;

/** Ids of posted journals by number; a number that is not found is left out. */
export async function findJournalIds(numbers: readonly string[]): Promise<Map<string, string>> {
  const distinct = [...new Set(numbers)];
  const ids = new Map<string, string>();
  for (let i = 0; i < distinct.length; i += LOOKUPS) {
    await Promise.all(distinct.slice(i, i + LOOKUPS).map(async (entryNumber) => {
      const { data } = await api.get<{ data: { id: string; entryNumber: string }[] }>('/journals', { params: { status: 'Submitted', search: entryNumber, limit: 200 } });
      const match = data.data.find((j) => j.entryNumber === entryNumber);
      if (match) ids.set(entryNumber, match.id);
    }));
  }
  return ids;
}

/** Body of POST /fixed-assets/confirm-legacy; an unknown journal number is reported on its row instead. */
export function legacyConfirmationBody(rows: readonly LegacyConfirmationRow[], journalIds: ReadonlyMap<string, string>) {
  return {
    assets: rows.map((r) => ({
      assetId: r.assetId,
      acquisitionSource: r.source,
      ...(r.source === 'LINK_JOURNAL' ? { acquisitionJournalEntryId: journalIds.get(r.journalNumber) } : {}),
      ...(r.openingAccumulated === null ? {} : { openingAccumulated: r.openingAccumulated }),
      ...(r.remainingMonths === null ? {} : { remainingMonths: r.remainingMonths }),
      ...(r.closedMonths ? { closedMonths: r.closedMonths } : {}),
    })),
  };
}

export const withUnknownJournals = (rows: readonly LegacyConfirmationRow[], journalIds: ReadonlyMap<string, string>): LegacyConfirmationRow[] =>
  rows.map((r) =>
    r.source === 'LINK_JOURNAL' && !journalIds.has(r.journalNumber)
      ? { ...r, error: rowError(r.line, [i18n.t('finance:fixedAssetUtils.import.unknownJournal', { number: r.journalNumber })]) }
      : r,
  );
