/** The reason of a journal on a control account and the closed year it corrects; nothing for any other journal. */
import { useTranslation } from 'react-i18next';

export function ControlJournalNote({ reason, year }: { reason?: string | null; year?: string | null }) {
  const { t } = useTranslation('yearRepair');
  if (!reason) return null;
  return (
    <p className="mt-1 text-xs break-words text-muted-foreground">
      {t('journal.reasonLine', { reason })}
      {year && ` · ${t('journal.yearLine', { name: year })}`}
    </p>
  );
}
