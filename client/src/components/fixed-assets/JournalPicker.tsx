/** Finds the posted journal that recorded an asset's purchase, by number, narration or account. */
import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, formatRupiah } from '@/lib/format';
import { can } from '@/lib/permissions';
import { useDebounce } from '@/hooks/useDebounce';
import type { ComboboxOption } from '@/components/shared';
import { ComboField } from './ComboField';

const PAGE = 50;
const SEARCH_DELAY_MS = 300;
const NARRATION_MAX = 32;
/**
 * Sources that can hold a purchase: typed, imported, from the cash book, or of a Payment Request (SYSTEM_DOC,
 * null on old ones). The server also refuses the other SYSTEM_DOC journals; the list does not say which they are.
 */
const PURCHASE_SOURCES: ReadonlySet<string | null> = new Set(['MANUAL', 'IMPORT', 'CASH_BOOK', 'SYSTEM_DOC', null]);

export interface JournalRow {
  id: string;
  entryNumber: string;
  date: string;
  narration: string | null;
  sourceType: string | null;
  reversedBy?: unknown;
  items: { accountId: string; debit: string | number; credit: string | number }[];
}

interface JournalPickerProps {
  value: string;
  onChange: (id: string) => void;
  /** Only journals that debit this account. */
  accountId?: string;
  error?: string;
}

/** The picker never shrinks this text, so a long one would push the number out of sight. */
const shorten = (text: string) => (text.length > NARRATION_MAX ? `${text.slice(0, NARRATION_MAX)}…` : text);

const netDebit = (j: JournalRow, accountId?: string) =>
  j.items.filter((i) => !accountId || i.accountId === accountId).reduce((sum, i) => sum + Number(i.debit) - (accountId ? Number(i.credit) : 0), 0);

export function JournalPicker({ value, onChange, accountId, error }: JournalPickerProps) {
  const { t } = useTranslation('finance');
  const allowed = can('journal', 'view');
  const [typed, setTyped] = useState('');
  const search = useDebounce(typed.trim(), SEARCH_DELAY_MS);
  /** Kept, because the next search may not find the chosen journal. */
  const [chosen, setChosen] = useState<ComboboxOption | null>(null);
  const query = useQuery({
    queryKey: ['journals', 'asset-link', accountId ?? '', search],
    queryFn: async () =>
      (await api.get<{ data: JournalRow[]; total: number }>('/journals', {
        params: { status: 'Submitted', limit: PAGE, ...(accountId ? { accountId } : {}), ...(search ? { search } : {}) },
      })).data,
    enabled: allowed,
    placeholderData: keepPreviousData,
  });

  const found = (query.data?.data ?? [])
    .filter((j) => !j.reversedBy && PURCHASE_SOURCES.has(j.sourceType) && netDebit(j, accountId) > 0)
    .map((j) => ({
      value: j.id,
      label: `${j.entryNumber} · ${formatDate(j.date)} · ${formatRupiah(netDebit(j, accountId))}`,
      hint: shorten(j.narration ?? ''),
    }));
  const options = chosen && chosen.value === value && !found.some((o) => o.value === value) ? [chosen, ...found] : found;
  const partial = (query.data?.total ?? 0) > PAGE;

  return (
    <ComboField
      label={t('assetAcquisition.journal')}
      required
      value={value}
      onChange={(id) => {
        setChosen(options.find((o) => o.value === id) ?? null);
        onChange(id);
      }}
      options={options}
      placeholder={t('assetAcquisition.journalPlaceholder')}
      searchPlaceholder={t('assetAcquisition.journalSearch')}
      onSearchChange={setTyped}
      loading={query.isFetching}
      hint={partial ? t('assetAcquisition.journalPartial', { count: PAGE }) : t('assetAcquisition.journalHint')}
      error={!allowed ? t('assetAcquisition.journalNoAccess') : query.isError ? t('assetAcquisition.journalFailed') : error}
    />
  );
}
