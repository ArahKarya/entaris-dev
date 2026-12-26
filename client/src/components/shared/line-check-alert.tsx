import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** Why the form was not saved: the incomplete lines of useLineCheck. */
export function LineCheckAlert({ messages }: { messages: readonly string[] }) {
  const { t } = useTranslation('common');
  if (messages.length === 0) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-subtle px-3 py-2.5 text-sm text-danger-text">
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0">
        <p className="font-medium">{t('lineCheck.title')}</p>
        <ul className="mt-0.5">
          {messages.map((message) => <li key={message}>{message}</li>)}
        </ul>
      </div>
    </div>
  );
}
