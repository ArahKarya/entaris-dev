/**
 * Asks before saving something that is allowed but probably not meant: `ask` saves at once when there is
 * nothing to ask, and else shows the points in one dialog whose confirm button saves.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';

interface PendingSave {
  questions: readonly string[];
  save: () => void;
}

export function useSaveQuestions(): { ask: (questions: readonly string[], save: () => void) => void; dialog: ReactNode } {
  const { t } = useTranslation('common');
  const [pending, setPending] = useState<PendingSave | null>(null);
  const [open, setOpen] = useState(false);

  const ask = (questions: readonly string[], save: () => void) => {
    if (questions.length === 0) {
      save();
      return;
    }
    setPending({ questions, save });
    setOpen(true);
  };

  const dialog = (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title={t('saveQuestions.title')}
      confirmLabel={t('saveQuestions.confirm')}
      cancelLabel={t('saveQuestions.cancel')}
      onConfirm={() => pending?.save()}
    >
      <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
        {pending?.questions.map((q) => <li key={q}>{q}</li>)}
      </ul>
    </ConfirmDialog>
  );
  return { ask, dialog };
}
