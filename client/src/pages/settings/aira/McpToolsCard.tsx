import { useEffect, useId, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { cap, can } from '@/lib/permissions';
import { ConfirmDialog, EmptyState, LoadingState, Pagination, StatusBadge, type Paginated } from '@/components/shared';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { AiraSwitchKey } from './AiraSwitchesCard';
import { AIRA_TOOLS_KEY, MCP_STATUS_KEY } from './keys';
import { TOOLSETS } from './mcpTokenForm';

type Setting = 'auto' | 'must_approve';

/** One row of GET /ai/config/tools?page= (server: mcp/toolSettings.ts). */
export interface ToolRow {
  name: string;
  desc: string;
  toolset: string | null;
  risk: 'read' | 'write' | 'critical';
  toolClass: 'kendali' | 'bebas' | 'biasa' | 'uang' | null;
  enabled: boolean;
  setting: Setting | null;
  runsForAll: boolean;
  documentApproval: boolean;
  locks: { option: AiraSwitchKey; scope: 'tool' | 'argument' | 'auto'; arg?: string }[];
}
type ToolPage = Paginated<ToolRow> & { guardsReadable: boolean };
interface Change { name: string; body: { enabled: boolean } | { tier: Setting | null } }

const PAGE_SIZE = 25;
const ALL = '__all';
const DEFAULT = '__default';
const RISK_VARIANT: Record<ToolRow['risk'], BadgeProps['variant']> = { read: 'success', write: 'warning', critical: 'danger' };
const FILTERS = {
  toolset: TOOLSETS,
  risk: ['read', 'write', 'critical'],
  toolClass: ['bebas', 'biasa', 'uang', 'kendali'],
  status: ['off', 'auto', 'must_approve', 'locked'],
} as const;
type FilterKey = keyof typeof FILTERS;
const FILTER_KEYS = Object.keys(FILTERS) as FilterKey[];

function ToolItem({ row, canEdit, busy, onChange }: { row: ToolRow; canEdit: boolean; busy: boolean; onChange: (body: Change['body']) => void }) {
  const { t } = useTranslation('aira');
  const autoLocked = row.locks.some((lock) => lock.scope === 'auto');
  return (
    <li className="flex flex-col gap-3 p-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="break-all font-mono text-sm font-medium text-foreground">{row.name}</p>
          <Badge variant={RISK_VARIANT[row.risk]}>{t(`mcp.tools.risk.${row.risk}`)}</Badge>
          {row.toolClass && <Badge variant="neutral">{t(`mcp.tools.toolClass.${row.toolClass}`)}</Badge>}
          {!row.enabled && <StatusBadge label={t('mcp.tools.status.off')} tone="danger" />}
        </div>
        <p className="line-clamp-2 break-words text-xs text-muted-foreground">{row.desc}</p>
        {row.runsForAll && <p className="text-xs font-medium text-warning-text">{t('mcp.tools.runsForAll')}</p>}
        {row.documentApproval && row.setting === 'must_approve' && <p className="text-xs text-muted-foreground">{t('mcp.tools.documentApproval')}</p>}
        {row.locks.map((lock) => (
          <p key={lock.option} className="break-words text-xs text-info-text">
            {t(`mcp.tools.locks.${lock.scope}`, { name: t(`mcp.switches.items.${lock.option}.name`), arg: lock.arg })}
          </p>
        ))}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
        {row.risk !== 'read' && (
          <Select value={row.setting ?? DEFAULT} disabled={!canEdit || busy} onValueChange={(v) => onChange({ tier: v === DEFAULT ? null : (v as Setting) })}>
            <SelectTrigger className="min-w-0 flex-1 sm:w-60 sm:flex-none" aria-label={t('mcp.tools.settingFor', { name: row.name })}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT}>{t('mcp.tools.default')}</SelectItem>
              <SelectItem value="auto" disabled={autoLocked}>{t('mcp.tools.status.auto')}</SelectItem>
              <SelectItem value="must_approve">{t('mcp.tools.status.must_approve')}</SelectItem>
            </SelectContent>
          </Select>
        )}
        <Switch className="ml-auto" checked={row.enabled} disabled={!canEdit || busy} onCheckedChange={(enabled) => onChange({ enabled })} aria-label={t('mcp.tools.enabledFor', { name: row.name })} />
      </div>
    </li>
  );
}

/** Every tool an agent can call: search, switch off, and whether it waits for approval. One page at a time. */
export function McpToolsCard() {
  const { t } = useTranslation('aira');
  const id = useId();
  const qc = useQueryClient();
  const canEdit = can('settings', 'edit') && cap('rbac.manage');
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<Partial<Record<FilterKey, string>>>({});
  const [page, setPage] = useState(1);
  /** The tool that is about to run at once for everybody. */
  const [asking, setAsking] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(typed.trim()); setPage(1); }, 300);
    return () => window.clearTimeout(timer);
  }, [typed]);

  const params = { page, limit: PAGE_SIZE, ...(search ? { search } : {}), ...filters };
  const tools = useQuery<ToolPage>({
    queryKey: [...AIRA_TOOLS_KEY, params],
    queryFn: async () => (await api.get('/ai/config/tools', { params })).data,
    placeholderData: keepPreviousData,
  });

  // Sends the one field that changed: the other keeps its value.
  const change = useMutation({
    mutationFn: async ({ name, body }: Change) => api.patch(`/ai/config/tools/${name}`, body),
    onSuccess: (_r, { name }) => {
      toast.success(t('mcp.tools.saved', { name }));
      qc.invalidateQueries({ queryKey: MCP_STATUS_KEY });
    },
    onError: (e: { response?: { data?: { error?: string } } }) => toast.error(e.response?.data?.error ?? t('mcp.tools.saveFailed')),
    onSettled: () => qc.invalidateQueries({ queryKey: AIRA_TOOLS_KEY }),
  });
  const ask = (name: string, body: Change['body']) => ('tier' in body && body.tier === 'auto' ? setAsking(name) : change.mutate({ name, body }));

  // Toolset ids are shown as they are, like in the token form.
  const optionLabel = (key: FilterKey, value: string) => (key === 'toolset' ? value : t(`mcp.tools.${key}.${value}` as 'mcp.tools.status.off'));
  const rows = tools.data?.data ?? [];

  return (
    <SettingsCard title={t('mcp.tools.title')} description={t('mcp.tools.description')} contentClassName="space-y-3">
      <p className="text-xs text-muted-foreground">{t('mcp.tools.classHint')}</p>
      <div role="search" aria-label={t('mcp.tools.searchLabel')} className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Input
          type="search" className="col-span-2 lg:col-span-4" value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={100}
          aria-label={t('mcp.tools.searchLabel')} placeholder={t('mcp.tools.searchLabel')} autoComplete="off"
        />
        {FILTER_KEYS.map((key) => (
          <Select key={key} value={filters[key] ?? ALL} onValueChange={(v) => { setFilters((f) => ({ ...f, [key]: v === ALL ? undefined : v })); setPage(1); }}>
            <SelectTrigger id={`${id}-${key}`} aria-label={t(`mcp.tools.filters.${key}`)}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t(`mcp.tools.all.${key}`)}</SelectItem>
              {FILTERS[key].map((value) => <SelectItem key={value} value={value}>{optionLabel(key, value)}</SelectItem>)}
            </SelectContent>
          </Select>
        ))}
      </div>

      {tools.isLoading && <LoadingState label={t('mcp.tools.loading')} />}
      {tools.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-danger-text">
          {t('mcp.tools.loadFailed')}
          <Button size="sm" variant="outline" onClick={() => tools.refetch()}>{t('mcp.switches.retry')}</Button>
        </div>
      )}
      {tools.data && !tools.data.guardsReadable && <p role="status" className="text-xs text-warning-text">{t('mcp.tools.guardsUnreadable')}</p>}
      {tools.data && rows.length === 0 && <EmptyState title={t('mcp.tools.empty')} />}
      {rows.length > 0 && (
        <ul aria-label={t('mcp.tools.title')} className="divide-y divide-border rounded-lg border border-border">
          {rows.map((row) => <ToolItem key={row.name} row={row} canEdit={canEdit} busy={change.isPending} onChange={(body) => ask(row.name, body)} />)}
        </ul>
      )}
      {tools.data && <Pagination page={page} pageSize={PAGE_SIZE} total={tools.data.total} onPageChange={setPage} itemLabel="tool" className="border-t-0 px-0" />}

      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        title={t('mcp.tools.confirmAuto.title', { name: asking ?? '' })}
        description={t('mcp.tools.confirmAuto.description')}
        confirmLabel={t('mcp.tools.confirmAuto.confirm')}
        onConfirm={() => (asking ? change.mutateAsync({ name: asking, body: { tier: 'auto' } }) : undefined)}
      />
    </SettingsCard>
  );
}
