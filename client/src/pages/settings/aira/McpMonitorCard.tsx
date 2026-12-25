import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import api from '@/lib/api';
import { formatDate, formatDateTime, formatNumber } from '@/lib/format';
import { LoadingState, StatusBadge } from '@/components/shared';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { AIRA_MONITOR_KEY } from './keys';

interface AiraMonitor {
  registry: { loaded: number; skipped: string[] };
  pending: { count: number; oldest: { id: string; createdAt: string } | null };
  needsCheck: number;
  uncertain: number;
  pdfAvailable: boolean;
  expiringTokens: { id: string; name: string; expiresAt: string }[];
  surge: { today: number; average: number | null; high: boolean };
  events: { state: 'aktif' | 'mati' | 'alamat_salah' | 'tanpa_rahasia'; waiting: number; failed: number };
}

type Tone = 'success' | 'warning' | 'danger' | 'neutral';
interface Line { key: 'registry' | 'pending' | 'needsCheck' | 'uncertain' | 'surge' | 'tokens' | 'pdf' | 'events'; tone: Tone; value: string; detail?: ReactNode }

const linkClass = 'text-primary underline-offset-4 hover:underline';
const SHOWN_NAMES = 5;

/** State of the AIRA layer, one line per signal. It only tells; super-admins are also notified about the urgent ones. */
export function McpMonitorCard() {
  const { t } = useTranslation('aira', { keyPrefix: 'mcp.monitor' });
  const { data, error } = useQuery<AiraMonitor>({
    queryKey: AIRA_MONITOR_KEY,
    queryFn: async () => (await api.get('/ai/mcp/monitor')).data,
    refetchInterval: 60_000,
  });

  const lines = ({ registry, pending, needsCheck, uncertain, pdfAvailable, expiringTokens, surge, events }: AiraMonitor): Line[] => [
    {
      key: 'registry',
      tone: registry.loaded === 0 ? 'danger' : registry.skipped.length ? 'warning' : 'success',
      value: registry.loaded === 0 ? t('registryEmpty') : t('registryLoaded', { total: formatNumber(registry.loaded) }),
      detail: registry.skipped.length > 0 && t('registrySkipped', {
        total: formatNumber(registry.skipped.length),
        names: `${registry.skipped.slice(0, SHOWN_NAMES).join(', ')}${registry.skipped.length > SHOWN_NAMES ? ', …' : ''}`,
      }),
    },
    {
      key: 'pending', tone: 'neutral', value: formatNumber(pending.count),
      detail: pending.oldest && <Link className={linkClass} to={`/approvals?request=${pending.oldest.id}`}>{t('oldest', { at: formatDateTime(pending.oldest.createdAt) })}</Link>,
    },
    {
      key: 'needsCheck', tone: needsCheck ? 'warning' : 'success', value: formatNumber(needsCheck),
      detail: needsCheck > 0 && <Link className={linkClass} to="/approvals">{t('openApprovals')}</Link>,
    },
    { key: 'uncertain', tone: uncertain ? 'warning' : 'success', value: formatNumber(uncertain), detail: uncertain > 0 && t('uncertainHint') },
    {
      key: 'surge', tone: surge.high ? 'warning' : 'neutral', value: formatNumber(surge.today),
      detail: surge.average === null ? t('noAverage') : t(surge.high ? 'surgeHigh' : 'average', { average: formatNumber(surge.average, { maxDecimals: 1 }) }),
    },
    {
      key: 'tokens', tone: expiringTokens.length ? 'warning' : 'success', value: formatNumber(expiringTokens.length),
      detail: expiringTokens.length > 0 && expiringTokens.map((token) => t('tokenUntil', { name: token.name, date: formatDate(token.expiresAt) })).join(', '),
    },
    { key: 'pdf', tone: pdfAvailable ? 'success' : 'warning', value: t(pdfAvailable ? 'pdfYes' : 'pdfNo'), detail: !pdfAvailable && t('pdfHint') },
    {
      key: 'events',
      tone: events.state === 'mati' ? 'neutral' : events.state !== 'aktif' || events.failed ? 'warning' : 'success',
      value: t(events.state === 'mati' ? 'eventsOff' : events.state === 'aktif' ? 'eventsOn' : 'eventsNotSent'),
      detail: events.state === 'alamat_salah' ? t('eventsBadAddress') : events.state === 'tanpa_rahasia' ? t('eventsNoSecret')
        : (events.waiting > 0 || events.failed > 0) && t('eventsCount', { waiting: formatNumber(events.waiting), failed: formatNumber(events.failed) }),
    },
  ];

  return (
    <SettingsCard title={t('title')} description={t('description')}>
      {!data && error ? <p role="alert" className="text-sm text-danger-text">{t('loadFailed')}</p> : !data ? <LoadingState label={t('loading')} /> : (
        <dl className="divide-y divide-border rounded-lg border border-border">
          {lines(data).map(({ key, tone, value, detail }) => (
            <div key={key} className="flex items-start justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <dt className="text-sm font-medium text-foreground">{t(`items.${key}`)}</dt>
                {detail && <dd className="mt-0.5 break-words text-xs text-muted-foreground">{detail}</dd>}
              </div>
              <dd className="shrink-0"><StatusBadge label={value} tone={tone} /></dd>
            </div>
          ))}
        </dl>
      )}
    </SettingsCard>
  );
}
