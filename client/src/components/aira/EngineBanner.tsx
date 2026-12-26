// Shown while the AIRA service is switched off, the user has no AIRA access or the engine is offline: retry, plus a Settings
// link when isAdmin.

import { Link } from 'react-router-dom';
import { WifiOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { can } from '@/lib/permissions';
import type { EngineHealth } from './types';

interface EngineBannerProps {
  health: EngineHealth | undefined;
  checking: boolean;
  isAdmin: boolean;
  onRetry: () => void;
}

export function EngineBanner({ health, checking, isAdmin, onRetry }: EngineBannerProps) {
  const { t } = useTranslation('aira');
  if (!health) return null;
  const disabled = health.agenticEnabled === false;
  const noAccess = !disabled && health.airaAccess === false;
  if (!disabled && !noAccess && health.online) return null;
  const msg = disabled
    ? t('engineBanner.disabled')
    : noAccess
    ? t('engineBanner.noAccess')
    : !health.configured
    ? t('engineBanner.notConfigured')
    : health.reason === 'auth'
      ? t('engineBanner.keyRejected')
      : t('engineBanner.offline');
  return (
    <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-sm text-warning-text">
      {/* Phones: the text takes the whole first line, the buttons stand below it. */}
      <WifiOff className="size-4 shrink-0 max-sm:self-start max-sm:mt-0.5" aria-hidden />
      <span className="min-w-0 max-sm:basis-[calc(100%-1.5rem)] sm:flex-1">
        {msg} {!disabled && !noAccess && t('engineBanner.keepMessages')}
      </span>
      <Button type="button" size="sm" variant="outline" onClick={onRetry} loading={checking}>
        {t('engineBanner.retry')}
      </Button>
      {noAccess ? can('users', 'edit') && (
        <Link to="/users" className="text-xs font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {t('engineBanner.openUsers')}
        </Link>
      ) : isAdmin && (
        <Link to="/settings?tab=agentic" className="text-xs font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {t('engineBanner.openSettings')}
        </Link>
      )}
    </div>
  );
}
