/**
 * Reason and corrected year of a journal on a control account (rule 40). The years on offer are the closed ones
 * past their last day to reopen.
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { todayLocal } from '@/lib/date';
import { Field } from '@/components/shared';
import { OptionPicker } from '@/components/purchase-cash/OptionPicker';
import { Textarea } from '@/components/ui/textarea';
import { REASON_MIN, type ControlJournalInput, type ControlNeed } from './controlJournal';

interface FiscalYear { id: string; name: string; isClosed: boolean; lastReopenDay: string }

interface Props {
  need: ControlNeed;
  value: ControlJournalInput;
  onChange: (value: ControlJournalInput) => void;
}

export function ControlJournalFields({ need, value, onChange }: Props) {
  const { t } = useTranslation('yearRepair');
  const years = useQuery({
    queryKey: ['fiscal-years'],
    queryFn: async () => (await api.get<FiscalYear[]>('/fiscal-years')).data,
    enabled: need.year,
  });
  if (!need.reason) return null;
  const today = todayLocal();
  const options = (years.data ?? []).filter((y) => y.isClosed && y.lastReopenDay < today).map((y) => ({ value: y.id, label: y.name }));
  const short = value.reason.trim() !== '' && value.reason.trim().length < REASON_MIN;
  return (
    <section aria-labelledby="control-journal-title" className="space-y-3 rounded-lg border border-warning/30 bg-warning-subtle p-3">
      <div>
        <h3 id="control-journal-title" className="text-sm font-medium text-foreground">{t('journal.title')}</h3>
        <p className="text-xs text-muted-foreground">{t('journal.hint')}</p>
      </div>
      <Field label={t('journal.reason')} required error={short ? t('journal.reasonShort') : undefined}>
        <Textarea
          value={value.reason}
          rows={2}
          maxLength={500}
          placeholder={t('journal.reasonPlaceholder')}
          onChange={(e) => onChange({ ...value, reason: e.target.value })}
        />
      </Field>
      {need.year && (
        <Field label={t('journal.originYear')} required hint={years.isSuccess && options.length === 0 ? t('journal.noOriginYear') : t('journal.originYearHint')}>
          <OptionPicker
            value={value.originFiscalYearId}
            onChange={(originFiscalYearId) => onChange({ ...value, originFiscalYearId })}
            options={options}
            placeholder={t('journal.originYearPlaceholder')}
            loading={years.isLoading}
          />
        </Field>
      )}
    </section>
  );
}
