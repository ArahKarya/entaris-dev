import { AlertTriangle } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { LoadError } from '@/components/shared';
import { apiError } from '@/components/fixed-assets/errors';
import { PR_ENDPOINT } from './payment-request';

/** The server answers 404 for a request of somebody else as well. */
const isNotFound = (error: unknown) => (error as { response?: { status?: number } } | null)?.response?.status === 404;

/** Shown instead of a payment request form that could not be loaded: why, "try again", and the way back. */
export function RequestLoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useTranslation('finance');
  const navigate = useNavigate();
  return (
    <LoadError
      error={error}
      onRetry={onRetry}
      title={t('requestLoadError.title')}
      description={apiError(error, t('requestLoadError.description'))}
      notFound={{ title: t('paymentRequestDetail.notFound.title'), description: t('paymentRequestDetail.notFound.description') }}
      action={<Button variant="outline" size="sm" onClick={() => navigate(PR_ENDPOINT)}>{t('paymentRequestDetail.notFound.back')}</Button>}
    />
  );
}

/** Shown with a request that is on screen but could not be read again: its action buttons may be missing. */
export function RequestRefreshError({ error, onRetry, retrying }: { error: unknown; onRetry: () => void; retrying: boolean }) {
  const { t } = useTranslation('finance');
  return (
    <div className="mr-auto flex flex-wrap items-center gap-3">
      <div role="alert" className="flex min-w-0 gap-2 text-sm text-foreground">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden />
        <div className="min-w-0">
          <p className="font-medium">{t('requestLoadError.refreshTitle')}</p>
          <p className="text-muted-foreground">
            {isNotFound(error) ? t('paymentRequestDetail.notFound.description') : apiError(error, t('requestLoadError.description'))}
          </p>
        </div>
      </div>
      <Button variant="outline" onClick={onRetry} loading={retrying}>{t('requestLoadError.retry')}</Button>
    </div>
  );
}
