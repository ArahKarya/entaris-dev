import { useTranslation } from 'react-i18next';
import { OptionPicker } from '@/components/purchase-cash/OptionPicker';
import { Button } from '@/components/ui/button';
import type { DocumentPickerState } from '@/hooks/useDocumentPicker';

interface DocumentPickerProps<T extends { id: string }> {
  id?: string;
  /** From useDocumentPicker. */
  picker: DocumentPickerState<T>;
  value: string;
  onChange: (id: string) => void;
  labelOf: (row: T) => string;
  /** Label of a preselected document the list does not hold. */
  selectedLabel?: string;
  placeholder: string;
  /** Said when there is no document at all to choose from. */
  noneText: string;
  'aria-label'?: string;
}

/** Server-searched document select that says when nothing matches and when the list did not load. */
export function DocumentPicker<T extends { id: string }>({
  picker, value, onChange, labelOf, selectedLabel, placeholder, noneText, ...rest
}: DocumentPickerProps<T>) {
  const { t } = useTranslation('common');
  const { rows, total, selected, failed, loading, searching } = picker;
  const none = !loading && !failed && !searching && rows.length === 0;
  return (
    <div className="space-y-1">
      <OptionPicker
        {...rest}
        value={value}
        onChange={(id) => { picker.remember(id); onChange(id); }}
        options={rows.map((r) => ({ value: r.id, label: labelOf(r) }))}
        selectedLabel={selected ? labelOf(selected) : selectedLabel}
        placeholder={placeholder}
        onSearchChange={picker.setSearch}
        loading={loading}
        emptyText={failed ? t('errors.loadFailed') : none ? noneText : undefined}
      />
      {failed && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger-text">
          {t('documentPicker.loadFailed')}
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-0" onClick={picker.retry}>
            {t('actions.retry')}
          </Button>
        </div>
      )}
      {none && <p className="text-xs text-muted-foreground">{noneText}</p>}
      {!loading && total > rows.length && (
        <p className="text-xs text-muted-foreground">{t('documentPicker.more', { shown: rows.length, total })}</p>
      )}
    </div>
  );
}
