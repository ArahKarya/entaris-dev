import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { Field, LoadingState, StatusBadge } from '@/components/shared';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { TypedConfirmDialog } from '@/components/settings/TypedConfirmDialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { AIRA_SWITCHES_KEY } from './keys';

/** Keys of the server (AIRA_SWITCHES in services/airaSwitches.ts); each has its texts in aira:mcp.switches.items. */
type AiraSwitchKey = 'wajib_kunci' | 'tahan_sesudah_tak_pasti' | 'putusan_oleh_orang' | 'kendali_oleh_orang' | 'kunci_auto'
  | 'tahan_antrean_dicabut' | 'batas_pending' | 'konfirmasi_sendiri' | 'grup_ringkas' | 'satu_panggilan';

interface AiraSwitchRow {
  key: AiraSwitchKey;
  kind: 'pengaman' | 'fitur';
  enabled: boolean;
  reason: string | null;
  changedAt: string | null;
  changedByName: string | null;
}
interface SwitchesView { data: AiraSwitchRow[]; canChange: boolean }

/** Same minimum as the server (services/airaSwitches.ts). */
const REASON_MIN = 10;
const REASON_MAX = 500;

/** Guard options for AIRA: all off until a super-admin switches one on, with a typed confirmation and a reason. */
export function AiraSwitchesCard() {
  const { t } = useTranslation('aira');
  const qc = useQueryClient();
  const [target, setTarget] = useState<AiraSwitchRow | null>(null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');

  const view = useQuery<SwitchesView>({ queryKey: AIRA_SWITCHES_KEY, queryFn: async () => (await api.get('/ai/mcp/switches')).data });
  const change = useMutation({
    mutationFn: async (row: AiraSwitchRow) => (await api.put<SwitchesView>(`/ai/mcp/switches/${row.key}`, { enabled: !row.enabled, reason: reason.trim() })).data,
    onSuccess: (data, row) => {
      qc.setQueryData(AIRA_SWITCHES_KEY, data);
      setOpen(false);
      toast.success(t(row.enabled ? 'mcp.switches.turnedOff' : 'mcp.switches.turnedOn', { name: t(`mcp.switches.items.${row.key}.name`) }));
    },
    onError: (e: { response?: { data?: { error?: string } } }) => {
      toast.error(e.response?.data?.error ?? t('mcp.switches.changeFailed'));
      qc.invalidateQueries({ queryKey: AIRA_SWITCHES_KEY });
    },
  });

  const ask = (row: AiraSwitchRow) => {
    setTarget(row);
    setReason('');
    setOpen(true);
  };
  const guards = view.data?.data.filter((row) => row.kind === 'pengaman') ?? [];
  const action = target?.enabled ? 'off' : 'on';

  return (
    <SettingsCard title={t('mcp.switches.title')} description={t('mcp.switches.description')} contentClassName="space-y-3">
      {view.isLoading && <LoadingState label={t('mcp.switches.loading')} />}
      {view.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-danger-text">
          {t('mcp.switches.loadFailed')}
          <Button size="sm" variant="outline" onClick={() => view.refetch()}>{t('mcp.switches.retry')}</Button>
        </div>
      )}
      {view.data && (
        <section aria-labelledby="aira-guards" className="space-y-2">
          <h3 id="aira-guards" className="text-sm font-semibold text-foreground">{t('mcp.switches.guards')}</h3>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {guards.map((row) => {
              const name = t(`mcp.switches.items.${row.key}.name`);
              return (
                <li key={row.key} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-medium text-foreground">{name}</p>
                      <StatusBadge label={t(row.enabled ? 'mcp.switches.on' : 'mcp.switches.off')} tone={row.enabled ? 'warning' : 'neutral'} />
                    </div>
                    <p className="text-xs text-muted-foreground">{t(`mcp.switches.items.${row.key}.effect`)}</p>
                    {row.changedAt && (
                      <p className="break-words text-xs text-muted-foreground">
                        {t('mcp.switches.changed', { name: row.changedByName ?? t('mcp.switches.someone'), time: formatDateTime(row.changedAt), reason: row.reason ?? '—' })}
                      </p>
                    )}
                  </div>
                  {view.data.canChange && (
                    <Button
                      size="sm" variant="outline" className="shrink-0 self-start" onClick={() => ask(row)}
                      aria-label={`${t(row.enabled ? 'mcp.switches.turnOff' : 'mcp.switches.turnOn')}: ${name}`}
                    >
                      {t(row.enabled ? 'mcp.switches.turnOff' : 'mcp.switches.turnOn')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {!view.data.canChange && <p className="text-xs text-muted-foreground">{t('mcp.switches.adminOnly')}</p>}
        </section>
      )}

      <TypedConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t(`mcp.switches.confirm.${action}.title`, { name: target ? t(`mcp.switches.items.${target.key}.name`) : '' })}
        description={action === 'on' && target ? t(`mcp.switches.items.${target.key}.effect`) : t('mcp.switches.confirm.off.description')}
        keyword={t(`mcp.switches.confirm.${action}.keyword`)}
        confirmLabel={t(action === 'on' ? 'mcp.switches.turnOn' : 'mcp.switches.turnOff')}
        confirmDisabled={reason.trim().length < REASON_MIN}
        loading={change.isPending}
        onConfirm={() => target && change.mutate(target)}
      >
        <Field label={t('mcp.switches.reason')} hint={t('mcp.switches.reasonHint', { min: REASON_MIN })} required>
          <Textarea rows={2} maxLength={REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} disabled={change.isPending} />
        </Field>
      </TypedConfirmDialog>
    </SettingsCard>
  );
}
