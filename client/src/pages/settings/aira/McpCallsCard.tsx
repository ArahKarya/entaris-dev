import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import type { ColumnDef } from '@tanstack/react-table';
import { Download } from 'lucide-react';
import api from '@/lib/api';
import { airaDocumentLink } from '@/lib/airaDocumentLink';
import { formatDateTime, formatNumber, formatRupiah } from '@/lib/format';
import { decisionViewer } from '@/components/approvals/decision-access';
import { Button } from '@/components/ui/button';
import { CALL_DECISIONS, DECISION_TONE, decisionLabel, type CallDecision } from '@/lib/mcpEndpoint';
import { useListState } from '@/hooks/useListState';
import { useTableDensity } from '@/hooks/useTableDensity';
import { ComboboxFilter, DataTable, FilterBar, StatusBadge, listTableProps, type Paginated } from '@/components/shared';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import type { McpTokenRow } from './McpTokensCard';
import { MCP_TOKENS_KEY } from './keys';

interface CallRow {
  id: string;
  tokenId: string;
  tokenName: string;
  actorUserId: string | null;
  actorName: string | null;
  channel: string | null;
  tool: string;
  risk: 'read' | 'write' | 'critical';
  decision: CallDecision;
  httpStatus: number | null;
  durationMs: number;
  approvalId: string | null;
  error: string | null;
  createdAt: string;
  /** Document a successful write recorded. */
  docId: string | null;
  docNumber: string | null;
  amount: string | null;
  /** It posted, but its value is not known. */
  amountUnknown: boolean;
  /** langsung = at once; persetujuan = after, or waiting for, an approval; null = nothing ran. */
  mode: 'langsung' | 'persetujuan' | null;
  clientIp: string | null;
  /** Rows a read tool handed to the agent. */
  rowCount: number | null;
}

const FILTERS = ['decision', 'tokenId', 'actor', 'startDate', 'endDate', 'posted', 'summary'] as const;
const RISK_VARIANT: Record<CallRow['risk'], BadgeProps['variant']> = { read: 'success', write: 'warning', critical: 'danger' };
const FILTER_DECISIONS = CALL_DECISIONS.filter((d) => d !== 'inflight');

/** An approved request has run: its call no longer waits. */
const shownDecision = (r: CallRow): CallDecision => (r.decision === 'queued' && r.httpStatus !== null && r.httpStatus !== 202 ? 'allowed' : r.decision);

async function downloadCalls(params: Record<string, string | number>): Promise<void> {
  const res = await api.get('/ai/mcp/calls', { params: { ...params, format: 'csv' }, responseType: 'blob' });
  const url = URL.createObjectURL(new Blob([res.data], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'riwayat-aira.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

type CloseOutcome = 'sudah_tercatat' | 'belum_tercatat';

/** Riwayat panggilan MCP (server-paged, filter di URL). */
export function McpCallsCard() {
  const { t } = useTranslation('aira');
  const list = useListState({ filters: FILTERS });
  const [density, setDensity] = useTableDensity();

  // search → filter nama tool (API: `tool`).
  const params = useMemo(() => {
    const { search, sort: _sort, ...rest } = list.params as Record<string, string | number>;
    return { ...rest, ...(search ? { tool: search } : {}) };
  }, [list.params]);

  const calls = useQuery({
    queryKey: ['ai-mcp-calls', params],
    queryFn: async () => (await api.get<Paginated<CallRow>>('/ai/mcp/calls', { params })).data,
    placeholderData: keepPreviousData,
  });
  const tokens = useQuery<McpTokenRow[]>({
    queryKey: MCP_TOKENS_KEY,
    queryFn: async () => (await api.get('/ai/mcp/tokens')).data,
  });

  const { mutate: download, isPending: downloading } = useMutation({
    mutationFn: () => {
      const { page: _page, limit: _limit, ...filter } = params as Record<string, string | number>;
      return downloadCalls(filter);
    },
    onError: () => toast.error(t('mcp.calls.downloadFailed')),
  });

  const qc = useQueryClient();
  const mayClose = useMemo(() => decisionViewer().mayDecide, []);
  // A call without a certain answer: a person who may decide approvals says whether it was recorded.
  const { mutate: closeCall, isPending: closing } = useMutation({
    mutationFn: async ({ id, outcome }: { id: string; outcome: CloseOutcome }) => (await api.post(`/ai/mcp/calls/${id}/resolve`, { outcome })).data,
    onSuccess: () => toast.success(t('mcp.calls.closed')),
    onError: (e: { response?: { data?: { error?: string } } }) => toast.error(e.response?.data?.error ?? t('mcp.calls.closeFailed')),
    onSettled: () => qc.invalidateQueries({ queryKey: ['ai-mcp-calls'] }),
  });

  const columns = useMemo<ColumnDef<CallRow>[]>(
    () => [
      {
        id: 'createdAt',
        header: t('mcp.calls.columns.time'),
        meta: { cellClassName: 'whitespace-nowrap' },
        cell: ({ row }) => <time dateTime={row.original.createdAt}>{formatDateTime(row.original.createdAt)}</time>,
      },
      {
        id: 'token',
        header: t('mcp.calls.columns.token'),
        meta: { hideBelow: 'xl', cellClassName: 'whitespace-nowrap' },
        cell: ({ row }) => row.original.tokenName,
      },
      {
        id: 'actor',
        header: t('mcp.calls.columns.actor'),
        meta: { cellClassName: 'max-w-44' },
        cell: ({ row }) => (
          <div className="min-w-0">
            <p className="truncate">{row.original.actorName ?? <span className="text-muted-foreground">—</span>}</p>
            {row.original.channel && <p className="truncate text-xs text-muted-foreground">{t('mcp.calls.via', { channel: row.original.channel })}</p>}
            {row.original.clientIp && <p className="truncate text-xs text-muted-foreground">{t('mcp.calls.from', { ip: row.original.clientIp })}</p>}
          </div>
        ),
      },
      {
        id: 'tool',
        header: t('mcp.calls.columns.tool'),
        meta: { cellClassName: 'max-w-56 text-xs' },
        cell: ({ row }) => (
          <div className="min-w-0">
            <p className="truncate font-mono">{row.original.tool}</p>
            {row.original.rowCount !== null && <p className="text-muted-foreground">{t('mcp.calls.rows', { count: row.original.rowCount, total: formatNumber(row.original.rowCount) })}</p>}
            {row.original.error && <p className="mt-0.5 whitespace-normal break-words text-danger-text">{row.original.error}</p>}
          </div>
        ),
      },
      {
        id: 'document',
        header: t('mcp.calls.columns.document'),
        meta: { cellClassName: 'max-w-52' },
        cell: ({ row: { original: r } }) => {
          const link = airaDocumentLink(r);
          const value = r.amount !== null ? formatRupiah(r.amount) : r.amountUnknown ? t('mcp.calls.amountUnknown') : null;
          if (!r.docNumber && !link && !value) return <span className="text-muted-foreground">—</span>;
          const label = r.docNumber ?? (link ? t('mcp.calls.open') : null);
          return (
            <div className="min-w-0">
              {label && (link
                ? <Link className="block truncate text-primary underline-offset-4 hover:underline" to={link}>{label}</Link>
                : <p className="truncate">{label}</p>)}
              {value && <p className="text-xs tabular-nums text-muted-foreground">{value}</p>}
            </div>
          );
        },
      },
      {
        id: 'risk',
        header: t('mcp.calls.columns.risk'),
        meta: { hideBelow: 'md' },
        cell: ({ row }) => <Badge variant={RISK_VARIANT[row.original.risk]}>{row.original.risk}</Badge>,
      },
      {
        id: 'decision',
        header: t('mcp.calls.columns.decision'),
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-1">
            <StatusBadge label={decisionLabel(shownDecision(row.original))} tone={DECISION_TONE[shownDecision(row.original)] ?? 'neutral'} />
            {row.original.mode && <span className="text-xs text-muted-foreground">{t(`mcp.calls.mode.${row.original.mode}`)}</span>}
            {mayClose && row.original.decision === 'uncertain' && (['sudah_tercatat', 'belum_tercatat'] as const).map((outcome) => (
              <Button key={outcome} size="sm" variant="outline" disabled={closing} onClick={() => closeCall({ id: row.original.id, outcome })}>
                {t(`mcp.calls.close.${outcome}`)}
              </Button>
            ))}
          </div>
        ),
      },
      {
        id: 'duration',
        header: t('mcp.calls.columns.duration'),
        meta: { hideBelow: 'xl', align: 'right', cellClassName: 'whitespace-nowrap tabular-nums' },
        cell: ({ row }) => `${row.original.durationMs} ms`,
      },
      {
        id: 'approval',
        header: t('mcp.calls.columns.approval'),
        meta: { hideBelow: 'sm' },
        cell: ({ row }) =>
          row.original.approvalId ? (
            <Link className="text-primary underline-offset-4 hover:underline" to={`/approvals?request=${row.original.approvalId}`}>
              {t('mcp.calls.open')}
            </Link>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
    ],
    [t, mayClose, closing, closeCall],
  );

  const decisionOptions = FILTER_DECISIONS.map((d: CallDecision) => ({ value: d, label: decisionLabel(d) }));
  const tokenOptions = (tokens.data ?? []).map((t) => ({ value: t.id, label: t.name }));

  return (
    <SettingsCard title={t('mcp.calls.title')} description={t('mcp.calls.description')} contentClassName="space-y-3"
      actions={(
        <Button size="sm" variant="outline" disabled={downloading} onClick={() => download()}>
          <Download aria-hidden />
          {t('mcp.calls.download')}
        </Button>
      )}
    >
      <FilterBar
        list={list}
        searchLabel={t('mcp.calls.searchLabel')}
        searchPlaceholder={t('mcp.calls.searchPlaceholder')}
        status={{ key: 'decision', label: t('mcp.calls.decisionFilter'), allLabel: t('mcp.calls.allDecisions'), options: decisionOptions }}
        dateRange
      >
        <ComboboxFilter
          label={t('mcp.calls.tokenFilter')}
          allLabel={t('mcp.calls.allTokens')}
          value={list.filters.tokenId}
          onChange={(v) => list.setFilter('tokenId', v)}
          options={tokenOptions}
        />
        <div className="w-full sm:w-48">
          <label htmlFor="mcp-actor-filter" className="sr-only">{t('mcp.calls.actorSearch')}</label>
          <Input
            id="mcp-actor-filter"
            value={list.filters.actor ?? ''}
            onChange={(e) => list.setFilter('actor', e.target.value)}
            placeholder={t('mcp.calls.actorSearch')}
            autoComplete="off"
          />
        </div>
        <div className="flex min-h-9 items-center gap-2 text-sm">
          <Switch id="mcp-posted-filter" checked={list.filters.posted === 'true'} onCheckedChange={(on) => list.setFilter('posted', on ? 'true' : '')} />
          <label htmlFor="mcp-posted-filter">{t('mcp.calls.postedOnly')}</label>
        </div>
        <div className="flex min-h-9 items-center gap-2 text-sm">
          <Switch id="mcp-summary-filter" checked={list.filters.summary === 'true'} onCheckedChange={(on) => list.setFilter('summary', on ? 'true' : '')} />
          <label htmlFor="mcp-summary-filter">{t('mcp.calls.summaryOnly')}</label>
        </div>
      </FilterBar>

      <DataTable
        {...listTableProps(list, calls.data?.total)}
        label={t('mcp.calls.tableLabel')}
        itemLabel={t('mcp.calls.itemLabel')}
        columns={columns}
        data={calls.data?.data}
        getRowId={(row) => row.id}
        loading={calls.isLoading}
        fetching={calls.isFetching && calls.isPlaceholderData}
        error={calls.error}
        onRetry={() => calls.refetch()}
        density={density}
        onDensityChange={setDensity}
        empty={{ title: t('mcp.calls.emptyTitle'), description: t('mcp.calls.emptyDescription') }}
      />
    </SettingsCard>
  );
}
