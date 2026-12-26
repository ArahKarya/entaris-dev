import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Pencil, PlugZap, Plus, RefreshCw, ShieldCheck, ShieldOff, TriangleAlert } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { can } from '@/lib/permissions';
import { savedBaseUrl } from '@/lib/mcpEndpoint';
import { formatDate, formatDateTime } from '@/lib/format';
import { formatRelativeTime } from '@/lib/auditDiff';
import { ConfirmDialog, EmptyState, Field, LoadingState } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { CodeLine, CopyButton } from './CopyButton';
import { MCP_STATUS_KEY, MCP_TOKENS_KEY } from './keys';
import { McpTokenCheckDialog } from './McpTokenCheckDialog';
import { McpTokenDialog } from './McpTokenDialog';
import { clientConfig, type ListView, type McpTokenRow } from './mcpTokenForm';

interface Revealed {
  title: string;
  name: string;
  token?: string;
  signingSecret: string;
  listView?: ListView;
}

const STATUS_BADGE = {
  active: { labelKey: 'mcp.tokens.statusActive', variant: 'success' },
  revoked: { labelKey: 'mcp.tokens.statusRevoked', variant: 'neutral' },
  expired: { labelKey: 'mcp.tokens.statusExpired', variant: 'warning' },
} as const;

function apiError(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } }).response?.data?.error || fallback;
}

/** Tampilan sekali pakai untuk token + signing secret (tidak dapat dilihat lagi). */
function RevealDialog({ revealed, onClose }: { revealed: Revealed | null; onClose: () => void }) {
  const { t } = useTranslation('aira');
  const [saved, setSaved] = useState(false);
  return (
    <Dialog open={revealed !== null} guardUnsaved={false} onOpenChange={(open) => { if (!open && saved) { setSaved(false); onClose(); } }}>
      <DialogContent size="md" hideClose>
        {revealed && (
          <div className="grid gap-4">
            <DialogHeader>
              <DialogTitle>{revealed.title}</DialogTitle>
              <DialogDescription>
                <Trans t={t} i18nKey="mcp.tokens.revealDescription" components={{ strong: <strong /> }} />
              </DialogDescription>
            </DialogHeader>

            {revealed.token && (
              <SecretField label={t('mcp.tokens.tokenField')} value={revealed.token} what={t('mcp.tokens.tokenWhat')} />
            )}
            <SecretField label={t('mcp.tokens.secretField')} value={revealed.signingSecret} what={t('mcp.tokens.secretWhat')} />
            {revealed.token && <CodeLine label={t('mcp.tokens.config')} value={clientConfig(savedBaseUrl(), revealed.token, revealed.listView)} what={t('mcp.tokens.config')} />}
            {revealed.token && (revealed.listView ?? 'penuh') === 'penuh' && <p className="text-xs text-muted-foreground">{t('mcp.tokens.configCompact')}</p>}

            <p className="flex items-start gap-2 rounded-md bg-warning-subtle px-3 py-2 text-xs text-warning-text">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span>{t('mcp.tokens.secretWarning')}</span>
            </p>

            <div className="flex items-center gap-2">
              <Checkbox id="mcp-secret-saved" checked={saved} onCheckedChange={(v) => setSaved(v === true)} />
              <Label htmlFor="mcp-secret-saved" className="text-sm font-normal text-foreground">
                {t('mcp.tokens.savedConfirm')}
              </Label>
            </div>

            <DialogFooter>
              <Button type="button" disabled={!saved} onClick={() => { setSaved(false); onClose(); }}>{t('mcp.tokens.done')}</Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function SecretField({ label, value, what }: { label: string; value: string; what: string }) {
  return (
    <Field label={label}>
      {(control) => (
        <div className="flex flex-wrap gap-2">
          <Input {...control} readOnly value={value} onFocus={(e) => e.currentTarget.select()} className="min-w-48 flex-1 basis-48 font-mono text-xs" />
          <CopyButton value={value} what={what} />
        </div>
      )}
    </Field>
  );
}

function TokenItem({ t, canEdit, onCheck, onConfirm, onEdit, onLimit, onRotate, onRevoke }: {
  t: McpTokenRow; canEdit: boolean; onCheck: () => void; onConfirm: () => void; onEdit: () => void; onLimit: () => void; onRotate: () => void; onRevoke: () => void;
}) {
  const { t: tr } = useTranslation(['aira', 'settings']);
  const st = STATUS_BADGE[t.status];
  const live = t.status === 'active' && !t.held;
  const people = t.allUsers
    ? tr(t.allowPrivileged ? 'mcp.tokens.everybody' : 'mcp.tokens.everybodyButHigh')
    : t.allowedUsers.map((u) => u.fullName ?? u.id).join(', ');
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-3">
      <div className="min-w-0 flex-1 basis-64 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="break-all font-medium text-foreground">{t.name}</span>
          {t.held ? <Badge variant="warning">{tr('mcp.tokens.held')}</Badge> : <Badge variant={st.variant}>{tr(st.labelKey)}</Badge>}
          {live && t.unlimited && <Badge variant="warning">{tr('mcp.tokens.unlimited')}</Badge>}
          {live && !t.unlimited && t.actsAsSuperAdmin && <Badge variant="warning">{tr('mcp.tokens.actsAsSuperAdmin')}</Badge>}
          {live && t.unconfirmedSuperAdmins.length > 0 && <Badge variant="warning">{tr('mcp.tokens.needsConfirm')}</Badge>}
        </div>
        <p className="font-mono text-xs text-muted-foreground">{t.prefix}…</p>
        {t.held && <p className="text-xs text-warning-text">{tr('mcp.tokens.heldHint')}</p>}
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <dt>{tr('mcp.tokens.actsFor')}</dt>
          <dd className="break-words text-foreground">
            {people}
            {/* The engine names this account in every call of the schedule. */}
            {t.tokenKind === 'jadwal' && <CopyButton value={t.allowedUserIds[0]} what={tr('mcp.tokens.userIdWhat', { name: people })} size="icon-sm" />}
          </dd>
          {t.tokenKind !== 'banyak_orang' && t.tokenKind !== 'jadwal' && (
            <>
              <dt>{tr('mcp.tokens.defaultActor')}</dt>
              <dd className="truncate text-foreground">{t.defaultActorName ?? tr('mcp.tokens.noActor')}</dd>
            </>
          )}
          <dt>{tr('mcp.tokens.maxTier')}</dt>
          <dd className="text-foreground">{t.maxTier === 'read' || t.maxTier === 'standard' ? tr(`settings:users.airaTier.${t.maxTier}`) : t.maxTier ?? tr('mcp.tokens.maxTierNone')}</dd>
          {t.allowedToolsets.length > 0 && (
            <>
              <dt>{tr('mcp.tokens.toolsets')}</dt>
              <dd className="break-words text-foreground">{t.allowedToolsets.join(', ')}</dd>
            </>
          )}
          {t.listView !== 'penuh' && (
            <>
              <dt>{tr('mcp.tokens.view')}</dt>
              <dd className="break-words text-foreground">{tr(`mcp.tokens.views.${t.listView}`)}{t.listToolsets.length > 0 && `: ${t.listToolsets.join(', ')}`}</dd>
            </>
          )}
          <dt>{tr('mcp.tokens.expires')}</dt>
          <dd className="text-foreground">{t.expiresAt ? formatDate(t.expiresAt) : tr('mcp.tokens.none')}</dd>
          {t.createdByName && (
            <>
              <dt>{tr('mcp.tokens.createdBy')}</dt>
              <dd className="break-words text-foreground">{t.createdByName}</dd>
            </>
          )}
          <dt>{tr('mcp.tokens.lastUsed')}</dt>
          <dd className="text-foreground">
            {t.lastUsedAt ? (
              <time dateTime={t.lastUsedAt} title={formatDateTime(t.lastUsedAt)}>
                {formatRelativeTime(t.lastUsedAt)}{t.lastUsedIp ? ` · ${t.lastUsedIp}` : ''}
              </time>
            ) : tr('mcp.tokens.never')}
          </dd>
          <dt>{tr('mcp.tokens.limit')}</dt>
          <dd className="text-foreground">{tr('mcp.tokens.perMinute', { rate: t.rateLimitPerMin })}</dd>
        </dl>
      </div>
      {canEdit && t.status !== 'revoked' && (
        <div className="flex flex-wrap gap-2">
          {live && t.unlimited && <Button type="button" variant="outline" size="sm" onClick={onLimit}>{tr('mcp.tokens.limitToken')}</Button>}
          <Button type="button" variant="outline" size="sm" onClick={onCheck}><PlugZap aria-hidden />{tr('mcp.check.open')}</Button>
          {t.held && <Button type="button" variant="outline" size="sm" onClick={onConfirm}><ShieldCheck aria-hidden />{tr('mcp.tokens.confirmHeld')}</Button>}
          {!t.held && <Button type="button" variant="outline" size="sm" onClick={onEdit}><Pencil aria-hidden />{tr('mcp.tokens.edit')}</Button>}
          {live && <Button type="button" variant="outline" size="sm" onClick={onRotate}><RefreshCw aria-hidden />{tr('mcp.tokens.rotate')}</Button>}
          {(live || t.held) && <Button type="button" variant="outline" size="sm" onClick={onRevoke} className="text-danger-text"><ShieldOff aria-hidden />{tr('mcp.tokens.revoke')}</Button>}
        </div>
      )}
    </li>
  );
}

/** Manajemen token MCP: buat (tampil sekali), ubah dan batasi, cabut, putar signing secret. */
export function McpTokensCard() {
  const { t } = useTranslation('aira');
  const qc = useQueryClient();
  const canEdit = can('settings', 'edit');
  /** The open form: a new token, or the token it changes. */
  const [form, setForm] = useState<{ row?: McpTokenRow; limit?: boolean } | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [checking, setChecking] = useState<McpTokenRow | null>(null);
  const [confirming, setConfirming] = useState<McpTokenRow | null>(null);
  const [rotating, setRotating] = useState<McpTokenRow | null>(null);
  const [revoking, setRevoking] = useState<McpTokenRow | null>(null);
  const [rejectRequests, setRejectRequests] = useState(false);
  const startRevoke = (row: McpTokenRow | null) => { setRejectRequests(false); setRevoking(row); };

  const { data: tokens, isLoading, error } = useQuery<McpTokenRow[]>({
    queryKey: MCP_TOKENS_KEY,
    queryFn: async () => (await api.get('/ai/mcp/tokens')).data,
  });

  const confirmHeld = useMutation({
    mutationFn: async (row: McpTokenRow) => (await api.post(`/ai/mcp/tokens/${row.id}/confirm-limits`)).data,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: MCP_TOKENS_KEY });
      qc.invalidateQueries({ queryKey: MCP_STATUS_KEY });
      toast.success(t('mcp.tokens.heldConfirmed'));
    },
    onError: (e) => toast.error(apiError(e, t('mcp.tokens.confirmHeldFailed'))),
  });

  const rotate = useMutation({
    mutationFn: async (t: McpTokenRow) => (await api.post(`/ai/mcp/tokens/${t.id}/rotate-secret`)).data as { name: string; signingSecret: string },
    onSuccess: (d) => {
      qc.invalidateQueries({ queryKey: MCP_TOKENS_KEY });
      setRevealed({ title: t('mcp.tokens.newSecretTitle'), name: d.name, signingSecret: d.signingSecret });
    },
    onError: (e) => toast.error(apiError(e, t('mcp.tokens.rotateFailed'))),
  });

  const revoke = useMutation({
    mutationFn: async (t: McpTokenRow) =>
      (await api.post(`/ai/mcp/tokens/${t.id}/revoke`, rejectRequests ? { rejectRequests } : {})).data as { requests?: { rejected: number; failed: { error: string }[] } },
    onSuccess: ({ requests }) => {
      qc.invalidateQueries({ queryKey: MCP_TOKENS_KEY });
      qc.invalidateQueries({ queryKey: MCP_STATUS_KEY });
      if (requests) qc.invalidateQueries({ queryKey: ['approval-requests'] });
      if (requests?.failed.length) toast.warning(t('mcp.tokens.revokedSomeWait', { rejected: requests.rejected, failed: requests.failed.length, reason: requests.failed[0].error }));
      else toast.success(requests ? t('mcp.tokens.revokedAndRejected', { total: requests.rejected }) : t('mcp.tokens.revoked'));
    },
    onError: (e) => toast.error(apiError(e, t('mcp.tokens.revokeFailed'))),
  });

  return (
    <SettingsCard
      title={t('mcp.tokens.title')}
      description={t('mcp.tokens.description')}
      actions={canEdit && <Button type="button" size="sm" onClick={() => setForm({})}><Plus aria-hidden />{t('mcp.tokens.create')}</Button>}
    >
      {isLoading ? (
        <LoadingState label={t('mcp.tokens.loading')} />
      ) : error ? (
        <p role="alert" className="text-sm text-danger-text">{apiError(error, t('mcp.tokens.loadFailed'))}</p>
      ) : !tokens || tokens.length === 0 ? (
        <EmptyState title={t('mcp.tokens.emptyTitle')} description={t('mcp.tokens.emptyDescription')} />
      ) : (
        <ul className="space-y-3" aria-label={t('mcp.tokens.listLabel')}>
          {tokens.map((t) => (
            <TokenItem key={t.id} t={t} canEdit={canEdit} onCheck={() => setChecking(t)} onConfirm={() => setConfirming(t)} onEdit={() => setForm({ row: t })} onLimit={() => setForm({ row: t, limit: true })} onRotate={() => setRotating(t)} onRevoke={() => startRevoke(t)} />
          ))}
        </ul>
      )}

      {form && (
        <McpTokenDialog
          {...form} onClose={() => setForm(null)}
          onCreated={(d) => { setForm(null); setRevealed({ title: t('mcp.tokens.createdTitle'), name: d.name, token: d.token, signingSecret: d.signingSecret, listView: d.listView }); }}
        />
      )}
      {checking && <McpTokenCheckDialog row={checking} onClose={() => setChecking(null)} />}
      <RevealDialog revealed={revealed} onClose={() => setRevealed(null)} />

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(o) => !o && setConfirming(null)}
        title={t('mcp.tokens.confirmHeldTitle', { name: confirming?.name ?? '' })}
        description={t('mcp.tokens.confirmHeldDescription')}
        confirmLabel={t('mcp.tokens.confirmHeld')}
        onConfirm={() => (confirming ? confirmHeld.mutateAsync(confirming) : undefined)}
      />
      <ConfirmDialog
        open={rotating !== null}
        onOpenChange={(o) => !o && setRotating(null)}
        tone="danger"
        title={t('mcp.tokens.rotateTitle', { name: rotating?.name ?? '' })}
        description={t('mcp.tokens.rotateDescription')}
        confirmLabel={t('mcp.tokens.rotate')}
        onConfirm={() => (rotating ? rotate.mutateAsync(rotating) : undefined)}
      />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(o) => !o && startRevoke(null)}
        tone="danger"
        title={t('mcp.tokens.revokeTitle', { name: revoking?.name ?? '' })}
        description={t('mcp.tokens.revokeDescription')}
        confirmLabel={t('mcp.tokens.revokeConfirm')}
        onConfirm={() => (revoking ? revoke.mutateAsync(revoking) : undefined)}
      >
        {!!revoking?.waitingRequests && (
          <div className="flex items-start gap-2">
            <Checkbox id="mcp-revoke-rejects" className="mt-0.5" checked={rejectRequests} onCheckedChange={(v) => setRejectRequests(v === true)} aria-describedby="mcp-revoke-rejects-hint" />
            <div className="min-w-0 space-y-1">
              <Label htmlFor="mcp-revoke-rejects" className="text-sm font-normal text-foreground">{t('mcp.tokens.revokeRejects', { total: revoking.waitingRequests })}</Label>
              <p id="mcp-revoke-rejects-hint" className="text-xs text-muted-foreground">{t('mcp.tokens.revokeRejectsHint')}</p>
            </div>
          </div>
        )}
      </ConfirmDialog>
    </SettingsCard>
  );
}
