/** The next due days of the schedule on the template form, computed by the server (GET /recurring/schedule-preview). */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate } from '@/lib/format';

interface Props {
  /** The template being edited; undefined for a new one. */
  templateId?: string;
  frequency: string;
  dayOfMonth: number | '';
  nextRunDate: string;
  endDate: string;
}

interface SchedulePreview {
  dueDays: string[];
  /** No due day follows the listed ones: the end date is reached. */
  ends: boolean;
}

const RecurringSchedulePreview = ({ templateId, frequency, dayOfMonth, nextRunDate, endDate }: Props) => {
  const { t } = useTranslation('finance');
  // Empty fields are left out: axios drops undefined params.
  const params = { templateId, frequency, dayOfMonth: dayOfMonth || undefined, nextRunDate, endDate: endDate || undefined };
  const { data, isError, isLoading } = useQuery({
    queryKey: ['recurring-schedule-preview', params],
    queryFn: async () => (await api.get('/recurring/schedule-preview', { params })).data as SchedulePreview,
    enabled: nextRunDate !== '',
    gcTime: 0,
    retry: false,
  });
  if (!nextRunDate) return null;

  return (
    <section aria-labelledby="rt-preview" className="rounded-lg bg-muted p-3 text-sm">
      <h3 id="rt-preview" className="font-medium text-foreground">{t('recurringTemplateModal.preview.title')}</h3>
      {isLoading && <p className="text-muted-foreground">{t('recurringTemplateModal.preview.loading')}</p>}
      {isError && <p className="text-muted-foreground">{t('recurringTemplateModal.preview.failed')}</p>}
      {data && data.dueDays.length === 0 && <p className="text-warning-text">{t('recurringTemplateModal.preview.none')}</p>}
      {data && data.dueDays.length > 0 && (
        <ol className="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 text-muted-foreground sm:grid-cols-3">
          {data.dueDays.map((day) => <li key={day} className="num">{formatDate(day)}</li>)}
        </ol>
      )}
      {data?.ends && data.dueDays.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">{t('recurringTemplateModal.preview.ends')}</p>
      )}
    </section>
  );
};

export default RecurringSchedulePreview;
