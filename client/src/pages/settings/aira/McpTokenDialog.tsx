import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { todayLocal } from '@/lib/date';
import { DateInput, Field, LoadingState } from '@/components/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { FormNumberInput } from '@/components/ui/number-input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { CopyButton } from './CopyButton';
import { MCP_STATUS_KEY, MCP_TOKENS_KEY } from './keys';
import {
  LIST_VIEWS, TOKEN_DAYS, TOOLSETS, changedBody, formOf, isIncluded, kindChange, newTokenForm, tokenBody,
  type ListView, type McpTokenRow, type TokenForm, type TokenKind, type TokenPerson,
} from './mcpTokenForm';

export interface CreatedToken { name: string; token: string; signingSecret: string; listView?: ListView }

interface McpTokenDialogProps {
  /** The token to change; left out: a new one. */
  row?: McpTokenRow;
  /** Opened by "limit this token". */
  limit?: boolean;
  onClose: () => void;
  onCreated: (created: CreatedToken) => void;
}

const NONE = '__none';
const KINDS: TokenKind[] = ['banyak_orang', 'satu_orang', 'jadwal'];

function Tick({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2">
      <Checkbox id={id} className="mt-0.5" checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />
      <Label htmlFor={id} className="text-sm font-normal text-foreground">{label}</Label>
    </div>
  );
}

const toggled = (list: string[], value: string, on: boolean) => (on ? [...list, value] : list.filter((x) => x !== value));

/** Create, change or limit a token: whom it acts for, its highest level, its toolsets and how long. Mounted while open. */
export function McpTokenDialog({ row, limit, onClose, onCreated }: McpTokenDialogProps) {
  const { t } = useTranslation(['aira', 'settings']);
  const qc = useQueryClient();
  const [form, setForm] = useState<TokenForm>(() => (row ? formOf(row, limit) : newTokenForm()));
  const [dateIncomplete, setDateIncomplete] = useState(false);
  const [error, setError] = useState('');
  const set = (change: Partial<TokenForm>) => setForm((f) => ({ ...f, ...change }));
  const one = form.kind === 'satu_orang';
  const schedule = form.kind === 'jadwal';

  const people = useQuery<{ data: TokenPerson[]; canChooseSuperAdmin: boolean }>({
    queryKey: ['ai-mcp-token-people'], queryFn: async () => (await api.get('/ai/mcp/token-people')).data,
  });
  const active = people.data?.data ?? [];
  // On the token but without AIRA access now, the default actor too: shown so they can be taken off.
  const named = [...(row?.allowedUsers ?? [])];
  if (row?.defaultActorUserId && !named.some((u) => u.id === row.defaultActorUserId)) named.push({ id: row.defaultActorUserId, fullName: row.defaultActorName });
  const gone = people.data ? named.filter((u) => !active.some((p) => p.id === u.id)) : [];
  const list: TokenPerson[] = [...active, ...gone.map((u) => ({ id: u.id, fullName: u.fullName ?? u.id, role: t('mcp.tokens.noAccess'), airaTier: null, superAdmin: false, privileged: false }))];
  const waiting = row?.unconfirmedSuperAdmins ?? [];
  const confirms = waiting.length > 0 && !!people.data?.canChooseSuperAdmin;
  const locked = (p: TokenPerson) => p.superAdmin && !people.data?.canChooseSuperAdmin;

  const save = useMutation({
    mutationFn: async () => {
      if (!row) return (await api.post('/ai/mcp/tokens', { tokenKind: form.kind, ...tokenBody(form) })).data as CreatedToken;
      const body = changedBody(row, form, confirms);
      if (Object.keys(body).length > 0) await api.patch(`/ai/mcp/tokens/${row.id}`, body);
      return null;
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: MCP_TOKENS_KEY });
      qc.invalidateQueries({ queryKey: MCP_STATUS_KEY });
      if (created) return onCreated(created);
      toast.success(t('mcp.tokens.saved'));
      onClose();
    },
    onError: (e: { response?: { data?: { error?: string } } }) => setError(e.response?.data?.error || t(row ? 'mcp.tokens.saveFailed' : 'mcp.tokens.createFailed')),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) return setError(t('mcp.tokens.nameRequired'));
    if (!schedule && !form.allUsers && form.people.length === 0) return setError(t('mcp.tokens.peopleRequired'));
    if (form.view === 'toolset' && form.viewToolsets.length === 0) return setError(t('mcp.tokens.viewToolsetsRequired'));
    if (dateIncomplete) return setError(t('mcp.tokens.dateIncomplete'));
    if (one && !form.expires) return setError(t('mcp.tokens.onePersonExpiry', { days: TOKEN_DAYS.satu_orang }));
    setError('');
    save.mutate();
  };

  const title = row ? t(limit ? 'mcp.tokens.limitTitle' : 'mcp.tokens.editTitle', { name: row.name }) : t('mcp.tokens.createTitle');
  return (
    <Dialog open onOpenChange={(o) => !o && !save.isPending && onClose()}>
      <DialogContent size="md">
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{t(limit ? 'mcp.tokens.limitDescription' : 'mcp.tokens.createDescription')}</DialogDescription>
          </DialogHeader>
          <Field label={t('mcp.tokens.nameLabel')} required hint={t('mcp.tokens.nameHint')}>
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} maxLength={80} autoComplete="off" />
          </Field>
          {!row && (
            <Field label={t('mcp.tokens.kind')} hint={t(`mcp.tokens.kindHint.${form.kind ?? 'banyak_orang'}`)}>
              {(control) => (
                <Select value={form.kind ?? undefined} onValueChange={(v) => set(kindChange(form, v as TokenKind))}>
                  <SelectTrigger {...control}><SelectValue /></SelectTrigger>
                  <SelectContent>{KINDS.map((k) => <SelectItem key={k} value={k}>{t(`mcp.tokens.kinds.${k}`)}</SelectItem>)}</SelectContent>
                </Select>
              )}
            </Field>
          )}

          {schedule && <p className="rounded-md bg-muted px-3 py-2 text-sm text-foreground">{t('mcp.tokens.scheduleNote')}</p>}
          {!schedule && (
            <fieldset className="grid gap-2">
              <legend className="mb-2 text-sm font-medium text-foreground">{t(one ? 'mcp.tokens.person' : 'mcp.tokens.people')}</legend>
              {!one && <Tick label={t('mcp.tokens.allUsers')} checked={form.allUsers} onChange={(allUsers) => set({ allUsers, allowPrivileged: false })} />}
              {form.allUsers && (
                <Tick label={t('mcp.tokens.allowPrivileged')} checked={form.allowPrivileged} disabled={!people.data?.canChooseSuperAdmin && !form.allowPrivileged} onChange={(allowPrivileged) => set({ allowPrivileged })} />
              )}
              {people.isLoading && <LoadingState label={t('mcp.tokens.peopleLoading')} />}
              {people.isError && <p role="alert" className="text-sm text-danger-text">{t('mcp.tokens.peopleFailed')}</p>}
              {people.data && list.length === 0 && <p className="text-sm text-muted-foreground">{t('mcp.tokens.peopleEmpty')}</p>}
              {list.length > 0 && (
                <ul className="max-h-56 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                  {list.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2 px-3 py-2">
                      <div className="min-w-0 space-y-1">
                        <Tick
                          label={p.fullName} checked={isIncluded(form, p)} disabled={form.allUsers || (locked(p) && !form.people.includes(p.id))}
                          onChange={(on) => set({ people: one ? (on ? [p.id] : []) : toggled(form.people, p.id, on) })}
                        />
                        <p className="flex flex-wrap items-center gap-1.5 pl-6 text-xs text-muted-foreground">
                          {p.role}{p.airaTier && ` · ${t(`settings:users.airaTier.${p.airaTier}`)}`}
                          {p.privileged && <Badge variant="warning">{t('mcp.tokens.privileged')}</Badge>}
                        </p>
                      </div>
                      <CopyButton value={p.id} what={t('mcp.tokens.userIdWhat', { name: p.fullName })} size="icon-sm" />
                    </li>
                  ))}
                </ul>
              )}
              {people.data && waiting.length > 0 && (
                <p className="rounded-md bg-warning-subtle px-3 py-2 text-xs text-warning-text">{t(confirms ? 'mcp.tokens.confirmBySaving' : 'mcp.tokens.askConfirm', { names: waiting.join(', ') })}</p>
              )}
              <p className="text-xs text-muted-foreground">{t('mcp.tokens.peopleHint')}</p>
              {people.data && !people.data.canChooseSuperAdmin && <p className="text-xs text-muted-foreground">{t('mcp.tokens.superAdminOnly')}</p>}
            </fieldset>
          )}

          {form.kind === null && (
            <Field label={t('mcp.tokens.defaultActor')} hint={t('mcp.tokens.defaultActorHint')}>
              {(control) => (
                <Select value={form.defaultActor ?? NONE} onValueChange={(v) => set({ defaultActor: v === NONE ? null : v })}>
                  <SelectTrigger {...control}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>{t('mcp.tokens.noActor')}</SelectItem>
                    {row?.defaultActorUserId && !list.some((p) => p.id === row.defaultActorUserId) && <SelectItem value={row.defaultActorUserId}>{row.defaultActorName ?? row.defaultActorUserId}</SelectItem>}
                    {list.map((p) => <SelectItem key={p.id} value={p.id} disabled={locked(p) && p.id !== row?.defaultActorUserId}>{p.fullName}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          <Field label={t('mcp.tokens.maxTier')} hint={schedule ? undefined : t('mcp.tokens.maxTierHint')}>
            {(control) => (
              <Select value={form.maxTier ?? NONE} onValueChange={(v) => set({ maxTier: v === NONE ? null : v })}>
                <SelectTrigger {...control}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {!schedule && <SelectItem value={NONE}>{t('mcp.tokens.maxTierNone')}</SelectItem>}
                  {(['standard', 'read'] as const).map((tier) => <SelectItem key={tier} value={tier}>{t(`settings:users.airaTier.${tier}`)}</SelectItem>)}
                </SelectContent>
              </Select>
            )}
          </Field>
          <details className="rounded-lg border border-border px-3 py-2">
            <summary className="cursor-pointer text-sm text-foreground">
              {t('mcp.tokens.toolsets')}: {form.toolsets.length ? form.toolsets.join(', ') : t('mcp.tokens.toolsetsAll')}
            </summary>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {TOOLSETS.map((x) => <Tick key={x} label={x} checked={form.toolsets.includes(x)} onChange={(on) => set({ toolsets: toggled(form.toolsets, x, on) })} />)}
            </div>
          </details>
          <Field label={t('mcp.tokens.view')} hint={t('mcp.tokens.viewHint')}>
            {(control) => (
              <Select value={form.view} onValueChange={(v) => set({ view: v as ListView })}>
                <SelectTrigger {...control}><SelectValue /></SelectTrigger>
                <SelectContent>{LIST_VIEWS.map((v) => <SelectItem key={v} value={v}>{t(`mcp.tokens.views.${v}`)}</SelectItem>)}</SelectContent>
              </Select>
            )}
          </Field>
          {form.view === 'toolset' && (
            <fieldset className="grid gap-2 rounded-lg border border-border px-3 py-2 sm:grid-cols-2">
              <legend className="px-1 text-sm text-foreground">{t('mcp.tokens.viewToolsets')}</legend>
              {TOOLSETS.filter((x) => form.toolsets.length === 0 || form.toolsets.includes(x) || form.viewToolsets.includes(x)).map((x) => (
                <Tick key={x} label={x} checked={form.viewToolsets.includes(x)} onChange={(on) => set({ viewToolsets: toggled(form.viewToolsets, x, on) })} />
              ))}
            </fieldset>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t(one ? 'mcp.tokens.expires' : 'mcp.tokens.expiresOptional')} hint={one ? t('mcp.tokens.onePersonExpiry', { days: TOKEN_DAYS.satu_orang }) : t('mcp.tokens.expiresHint')}>
              {(control) => (
                <DateInput id={control.id} value={form.expires} onChange={(expires) => set({ expires })} onIncompleteChange={setDateIncomplete} min={todayLocal()} max={one ? todayLocal(TOKEN_DAYS.satu_orang) : undefined} />
              )}
            </Field>
            <Field label={t('mcp.tokens.rateLimit')}>
              <FormNumberInput step={1} inputMode="numeric" min={1} max={6000} value={form.rate} onChange={(e) => set({ rate: e.target.value })} />
            </Field>
          </div>
          {error && <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-sm text-danger-text">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={save.isPending}>{t('mcp.tokens.cancel')}</Button>
            <Button type="submit" loading={save.isPending}>{t(row ? 'mcp.tokens.save' : 'mcp.tokens.create')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
