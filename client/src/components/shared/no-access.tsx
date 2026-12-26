import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { routeLabel } from '@/app/routes';
import { Button } from '@/components/ui/button';
import { EmptyState } from './empty-state';

/** Shown in place of a page the user has no view right for; the address stays, so nothing seems to have failed. */
export function NoAccess() {
  const { t } = useTranslation('common');
  const { pathname } = useLocation();
  return (
    <EmptyState
      icon={Lock}
      title={t('noAccess.title')}
      description={t('noAccess.description', { page: routeLabel(pathname) })}
      action={<Button asChild variant="outline"><Link to="/">{t('noAccess.home')}</Link></Button>}
    />
  );
}
