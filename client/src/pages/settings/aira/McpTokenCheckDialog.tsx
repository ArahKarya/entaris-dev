import { useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { formatDate, formatNumber } from '@/lib/format';
import { Field, StatusBadge } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { McpTokenRow, TokenPerson } from './mcpTokenForm';

type Tier = 'read' | 'standard' | 'direct';
interface Refusal { status: number; code: string }
/** Answer of POST /ai/mcp/tokens/:id/check (server: mcp/tokenCheck.ts). */
export interface TokenCheck {
  refusal: Refusal | null;
  token: { status: 'active' | 'revoked' | 'expired'; expiresAt: string | null; daysLeft: number | null };
  serviceEnabled: boolean;
  mustSign: boolean;
  secretReadable: boolean;
  person: { refusal: Refusal | null; fullName: string | null };
  level: { own: Tier; token: string | null; effective: Tier } | null;
  tools: { total: number; read: number; direct: number; approval: number } | null;
  /** false: write calls are answered "try again" for now, so only `tools.read` can be used. */
  guardsReadable: boolean;
  linkBase: string | null;
  engine: { configured: boolean; online: boolean; latencyMs: number | null };
}

type State = 'ok' | 'warn' | 'fail';
const TONE = { ok: 'success', warn: 'warning', fail: 'danger' } as const;
const BANNER = { ok: 'bg-success-subtle text-success-text', warn: 'bg-warning-subtle text-warning-text', fail: 'bg-danger-subtle text-danger-text' } as const;
/** From here on the end of the token is worth a warning. */
const SOON_DAYS = 14;

function Result({ result }: { result: TokenCheck }) {
  const { t } = useTranslation(['aira', 'settings']);
  const { token, person, level, tools, engine, refusal, guardsReadable } = result;
  const name = person.fullName ?? t('mcp.check.unknownPerson');
  const tier = (value: Tier) => t(`settings:users.airaTier.${value}`);
  const why = (r: Refusal) => t(`mcp.check.refusal.${r.code}` as 'mcp.check.refusal.actor_unknown', { defaultValue: r.code });
  const until = token.expiresAt ? formatDate(token.expiresAt) : '';
  const overall: State = refusal ? 'fail' : guardsReadable ? 'ok' : 'warn';

  const lines: { key: 'token' | 'service' | 'person' | 'signature' | 'level' | 'guards' | 'tools' | 'links' | 'engine'; state: State; text: string }[] = [
    {
      key: 'token',
      state: token.status !== 'active' ? 'fail' : token.daysLeft !== null && token.daysLeft <= SOON_DAYS ? 'warn' : 'ok',
      text: refusal?.code === 'token_held' ? why(refusal) : token.status !== 'active' ? t(`mcp.check.refusal.token_${token.status}`) : token.daysLeft === null ? t('mcp.check.noExpiry') : t('mcp.check.daysLeft', { count: token.daysLeft, date: until }),
    },
    { key: 'service', state: result.serviceEnabled ? 'ok' : 'fail', text: t(result.serviceEnabled ? 'mcp.check.serviceOn' : 'mcp.check.refusal.agentic_disabled') },
    { key: 'person', state: person.refusal ? 'fail' : 'ok', text: person.refusal ? why(person.refusal) : t('mcp.check.personServed') },
    {
      key: 'signature',
      state: result.secretReadable ? 'ok' : result.mustSign ? 'fail' : 'warn',
      text: result.secretReadable ? t(result.mustSign ? 'mcp.check.mustSign' : 'mcp.check.unsigned') : t('mcp.check.refusal.internal_error'),
    },
    ...(level ? [{ key: 'level' as const, state: 'ok' as const, text: level.effective === level.own ? tier(level.effective) : t('mcp.check.levelLimited', { level: tier(level.effective), own: tier(level.own) }) }] : []),
    ...(guardsReadable ? [] : [{ key: 'guards' as const, state: 'fail' as const, text: t('mcp.check.guardsUnreadable') }]),
    ...(tools ? [{
      key: 'tools' as const,
      state: tools.total > 0 && guardsReadable ? ('ok' as const) : ('warn' as const),
      text: guardsReadable
        ? t('mcp.check.toolCounts', { total: formatNumber(tools.total), read: formatNumber(tools.read), direct: formatNumber(tools.direct), approval: formatNumber(tools.approval) })
        : t('mcp.check.toolCountsReadOnly', { read: formatNumber(tools.read) }),
    }] : []),
    { key: 'links', state: result.linkBase ? 'ok' : 'warn', text: result.linkBase ?? t('mcp.check.noLinkBase') },
    {
      key: 'engine', state: engine.online ? 'ok' : 'warn',
      text: engine.online ? t('mcp.engine.connectedLatency', { latency: engine.latencyMs ?? 0 }) : t(engine.configured ? 'mcp.engine.offline' : 'mcp.engine.notConfigured'),
    },
  ];

  return (
    <div className="space-y-3">
      <p role="status" className={`rounded-md px-3 py-2 text-sm ${BANNER[overall]}`}>
        {refusal ? t('mcp.check.refused', { name, status: refusal.status, code: refusal.code }) : t(guardsReadable ? 'mcp.check.served' : 'mcp.check.servedReadOnly', { name })}
      </p>
      <ul aria-label={t('mcp.check.listLabel')} className="divide-y divide-border rounded-lg border border-border">
        {lines.map((line) => (
          <li key={line.key} className="flex items-start justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">{t(`mcp.check.lines.${line.key}`)}</p>
              <p className="break-words text-sm text-foreground">{line.text}</p>
            </div>
            <StatusBadge label={t(`mcp.check.state.${line.state}`)} tone={TONE[line.state]} className="shrink-0" />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What a call for one person through this token would get now. Mounted while open. */
export function McpTokenCheckDialog({ row, onClose }: { row: McpTokenRow; onClose: () => void }) {
  const { t } = useTranslation('aira');
  const people = useQuery<{ data: TokenPerson[] }>({ queryKey: ['ai-mcp-token-people'], queryFn: async () => (await api.get('/ai/mcp/token-people')).data });
  // Those on the token first, also without AIRA access now; then everybody else, to see why they are refused.
  const named = [...(row.defaultActorUserId ? [{ id: row.defaultActorUserId, fullName: row.defaultActorName }] : []), ...row.allowedUsers];
  const options = [...new Map([...(people.data?.data ?? []), ...named].map((p) => [p.id, p.fullName ?? p.id]))]
    .sort(([a], [b]) => Number(named.some((p) => p.id === b)) - Number(named.some((p) => p.id === a)));
  const [userId, setUserId] = useState(named[0]?.id ?? '');
  const check = useMutation({ mutationFn: async () => (await api.post<TokenCheck>(`/ai/mcp/tokens/${row.id}/check`, { userId })).data });
  const failed = check.error as { response?: { data?: { error?: string } } } | null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (userId) check.mutate();
  };
  return (
    <Dialog open guardUnsaved={false} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t('mcp.check.title', { name: row.name })}</DialogTitle>
            <DialogDescription>{t('mcp.check.description')}</DialogDescription>
          </DialogHeader>
          <Field label={t('mcp.check.person')} error={people.isError ? t('mcp.tokens.peopleFailed') : undefined}>
            {(control) => (
              <Select value={userId} onValueChange={(v) => { setUserId(v); check.reset(); }} disabled={check.isPending}>
                <SelectTrigger {...control}><SelectValue placeholder={t('mcp.check.choosePerson')} /></SelectTrigger>
                <SelectContent>{options.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}</SelectContent>
              </Select>
            )}
          </Field>
          {check.data && <Result result={check.data} />}
          {failed && <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-sm text-danger-text">{failed.response?.data?.error ?? t('mcp.check.failed')}</p>}
          <p className="text-xs text-muted-foreground">{t('mcp.check.rawTokenNote')}</p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{t('mcp.check.close')}</Button>
            <Button type="submit" loading={check.isPending} disabled={!userId}>{t('mcp.check.run')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
