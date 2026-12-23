/** Where an asset's cost comes from (E8-R4), with the account, journal or statement the source needs. */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Field } from '@/components/shared';
import { AccountPicker } from './AccountPicker';
import { EMPTY_SOURCE, isOneOf, type RegistrationSource, type SourceErrors, type SourceValue } from './acquisition';
import { JournalPicker } from './JournalPicker';
import type { CoaOption } from './types';

/** GET /coa/flat?rule=...: the accounts the server accepts as counter account. */
const COUNTER_RULE = 'asset_acquisition_counter';

interface AcquisitionSourceFieldsProps {
  sources: readonly RegistrationSource[];
  value: SourceValue;
  onChange: (value: SourceValue) => void;
  errors: SourceErrors;
  /** The asset account, when all assets share one: narrows the journals down. */
  assetAccountId?: string;
  /** An old asset is confirmed against what the ledger holds already, so nothing is asked about its opening. */
  isConfirmation?: boolean;
}

export function AcquisitionSourceFields({ sources, value, onChange, errors, assetAccountId, isConfirmation }: AcquisitionSourceFieldsProps) {
  const { t } = useTranslation('finance');
  const { source } = value;
  const counterQuery = useQuery({
    queryKey: ['coa-flat', COUNTER_RULE],
    queryFn: async () => {
      const { data } = await api.get<CoaOption[]>('/coa/flat', { params: { rule: COUNTER_RULE } });
      return data.filter((a) => !a.isGroup);
    },
    enabled: source === 'NEW_JOURNAL',
  });
  const sourceHint = () => {
    if (!source) return t('assetAcquisition.sourceHint');
    return isConfirmation && source !== 'NEW_JOURNAL' ? t(`assetAcquisition.confirmHints.${source}`) : t(`assetAcquisition.hints.${source}`);
  };

  return (
    <>
      <Field label={t('assetAcquisition.source')} required error={errors.source} hint={sourceHint()}>
        {(control) => (
          <Select value={source} onValueChange={(v) => isOneOf(sources, v) && onChange({ ...EMPTY_SOURCE, source: v })}>
            <SelectTrigger {...control}>
              <SelectValue placeholder={t('assetAcquisition.sourcePlaceholder')} />
            </SelectTrigger>
            <SelectContent>
              {sources.map((s) => (
                <SelectItem key={s} value={s}>{t(`assetAcquisition.sources.${s}`)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </Field>
      {source === 'NEW_JOURNAL' && (
        <AccountPicker
          label={t('assetAcquisition.counterAccount')}
          required
          value={value.counterAccountId}
          onChange={(counterAccountId) => onChange({ ...value, counterAccountId })}
          accounts={counterQuery.data ?? []}
          loading={counterQuery.isLoading}
          hint={t('assetAcquisition.counterHint')}
          error={counterQuery.isError ? t('assetAcquisition.errors.accountsFailed') : errors.counterAccountId}
        />
      )}
      {source === 'LINK_JOURNAL' && (
        <JournalPicker value={value.journalId} onChange={(journalId) => onChange({ ...value, journalId })} accountId={assetAccountId} error={errors.journalId} />
      )}
      {source === 'OPENING' && !isConfirmation && (
        <Field label={t('assetAcquisition.openingJournal')} required error={errors.openingJournal} hint={t('assetAcquisition.openingJournalHint')}>
          {(control) => (
            <Select value={value.openingJournal} onValueChange={(v) => isOneOf(['IN_GL', 'POST'], v) && onChange({ ...value, openingJournal: v })}>
              <SelectTrigger {...control}>
                <SelectValue placeholder={t('assetAcquisition.sourcePlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="IN_GL">{t('assetAcquisition.openingInGl')}</SelectItem>
                <SelectItem value="POST">{t('assetAcquisition.openingPost')}</SelectItem>
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
    </>
  );
}
