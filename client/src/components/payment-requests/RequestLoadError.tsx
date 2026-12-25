/** Shown instead of a payment request form that could not be loaded: why, "try again", and the way back. */
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/shared';
import { apiError } from '@/components/fixed-assets/errors';
import { PR_ENDPOINT } from './payment-request';

export function RequestLoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useTranslation('finance');
  const navigate = useNavigate();
  // The server answers 404 for a request of somebody else as well.
  const notFound = (error as { response?: { status?: number } } | null)?.response?.status === 404;
  return (
    <EmptyState
      kind="error"
      title={notFound ? t('paymentRequestDetail.notFound.title') : t('requestLoadError.title')}
      description={notFound ? t('paymentRequestDetail.notFound.description') : apiError(error, t('requestLoadError.description'))}
      action={
        <>
          <Button variant="outline" onClick={() => navigate(PR_ENDPOINT)}>{t('paymentRequestDetail.notFound.back')}</Button>
          <Button onClick={onRetry}>{t('requestLoadError.retry')}</Button>
        </>
      }
    />
  );
}
