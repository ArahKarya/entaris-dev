/** A question of the server about a registration or confirmation, with the fields that answer it, and a plain refusal. */
import type { ReactNode } from 'react';
import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cap } from '@/lib/permissions';
import { Checkbox } from '@/components/ui/checkbox';
import { NumberInput } from '@/components/ui/number-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { controlBase } from '@/components/ui/styles';
import { Field } from '@/components/shared';
import { MoneyInput } from '@/components/payment-requests/MoneyInput';
import { CLOSED_MONTHS_DECISIONS, CLOSED_MONTHS_UNDECIDED, isOneOf, OPENING_MAY_DUPLICATE, OPENING_REMAINING_MONTHS_REQUIRED } from './acquisition';
import type { ServerQuestion } from './useServerQuestion';

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="flex items-start gap-2 text-sm text-danger-text">
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
      {children}
    </p>
  );
}

/** `isConfirmation`: an old asset keeps the months of its own schedule, so the months left are not asked for. */
export function ServerQuestionBox({ question, isConfirmation }: { question: ServerQuestion; isConfirmation?: boolean }) {
  const { t } = useTranslation('finance');
  const { code, message, answer, setAnswer, error } = question;
  // Catching up posts against retained earnings.
  const decisions = cap('journal.control') ? CLOSED_MONTHS_DECISIONS : (['IN_OPENING'] as const);
  const askMonths = code === OPENING_REMAINING_MONTHS_REQUIRED || (answer.closedMonths === 'IN_OPENING' && !isConfirmation);

  return (
    <>
      {code && (
        <div role="alert" className="space-y-3 rounded-md border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
          <p>{message}</p>
          {code === OPENING_MAY_DUPLICATE && (
            <label className="flex cursor-pointer items-start gap-2 font-medium">
              <Checkbox className="mt-0.5" checked={answer.confirmed} onCheckedChange={(checked) => setAnswer({ confirmed: checked === true })} />
              <span>{t('assetAcquisition.confirmNotInGl')}</span>
            </label>
          )}
          {code === CLOSED_MONTHS_UNDECIDED && (
            <Field label={t('assetAcquisition.closedMonths.label')} required hint={decisions.length === 1 ? t('assetAcquisition.closedMonths.needsRight') : undefined}>
              {(control) => (
                <Select value={answer.closedMonths} onValueChange={(v) => isOneOf(decisions, v) && setAnswer({ closedMonths: v, accumulated: null, months: '' })}>
                  <SelectTrigger {...control}>
                    <SelectValue placeholder={t('assetAcquisition.sourcePlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {decisions.map((d) => (
                      <SelectItem key={d} value={d}>{t(`assetAcquisition.closedMonths.${d}`)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          {answer.closedMonths === 'IN_OPENING' && (
            <Field label={t('assetAcquisition.closedMonths.accumulated')} hint={t('assetAcquisition.closedMonths.accumulatedHint')}>
              {(control) => <MoneyInput {...control} value={answer.accumulated} onChange={(accumulated) => setAnswer({ accumulated })} />}
            </Field>
          )}
          {askMonths && (
            <Field
              label={t('assetAcquisition.remainingMonths')}
              required={code === OPENING_REMAINING_MONTHS_REQUIRED}
              hint={code === CLOSED_MONTHS_UNDECIDED ? t('assetAcquisition.closedMonths.monthsHint') : undefined}
            >
              <NumberInput
                className={`${controlBase} h-10 px-3 md:h-9`}
                min={1}
                step={1}
                inputMode="numeric"
                value={answer.months}
                onChange={(e) => setAnswer({ months: e.target.value })}
              />
            </Field>
          )}
        </div>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </>
  );
}
