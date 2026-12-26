import type { ReactNode } from 'react';
import { FileQuestion, Lock, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { EmptyState } from './empty-state';

interface Refusal { response?: { status?: number; data?: { error?: unknown } } }

const statusOf = (error: unknown) => (error as Refusal | null | undefined)?.response?.status;

export interface LoadErrorProps {
  /** The error of the query: tells "not found" and "no access" apart from a failed load. */
  error?: unknown;
  onRetry?: () => void;
  /** Texts for a failed load; the default is "Data gagal dimuat". */
  title?: ReactNode;
  description?: ReactNode;
  /** Texts for one document that the server does not know (404). Without it a 404 counts as a failed load. */
  notFound?: { title: ReactNode; description?: ReactNode };
  /** Another way out next to "Coba lagi", e.g. back to the list. */
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}

/** The one state for data that could not be read, with "Coba lagi". An empty list has `EmptyState`. */
export function LoadError({ error, onRetry, title, description, notFound, action, compact, className }: LoadErrorProps) {
  const { t } = useTranslation('common');
  const status = statusOf(error);
  if (status === 404 && notFound) {
    return (
      <EmptyState
        kind="error"
        icon={FileQuestion}
        title={notFound.title}
        description={notFound.description ?? t('loadError.notFound')}
        action={action}
        compact={compact}
        className={className}
      />
    );
  }
  if (status === 403) {
    const reason = (error as Refusal).response?.data?.error;
    return (
      <EmptyState
        kind="error"
        icon={Lock}
        title={t('loadError.forbidden')}
        description={typeof reason === 'string' && reason ? reason : t('loadError.forbiddenDescription')}
        action={action}
        compact={compact}
        className={className}
      />
    );
  }
  return (
    <EmptyState
      kind="error"
      title={title}
      description={description}
      action={
        (action || onRetry) && (
          <>
            {action}
            {onRetry && (
              <Button variant="outline" size="sm" onClick={onRetry}>
                <RotateCcw aria-hidden />
                {t('actions.retry')}
              </Button>
            )}
          </>
        )
      }
      compact={compact}
      className={className}
    />
  );
}
