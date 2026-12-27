import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, Calculator, Factory, TrendingDown, TrendingUp } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import api from '../../lib/api';
import { formatNumber, formatRupiah, formatDate, formatPercentPoints } from '@/lib/format';
import { cn } from '@/lib/utils';
import { StatCard, type StatDelta } from '../shared/stat-card';
import { WidgetCard } from '../dashboard-kit/WidgetCard';
import { ChartFrame } from '../dashboard-kit/ChartFrame';
import { MiniTable } from '../dashboard-kit/MiniTable';
import { AXIS_TICK, GRID_STROKE, TOOLTIP_STYLE } from '../dashboard-kit/chart-theme';
import { useChartAnimation } from '@/contexts/motion-context';

interface YieldPoint { date: string; avgYield: number; count: number }
interface TopItem { id: string; name: string; unit: string; quantity: number }
interface YieldRun { runNumber: string; date: string; yieldPct: number }
interface PerProduct {
  itemId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  runs: number;
  totalQty: number;
  avgComputedHpp: number;
  latestComputedHpp: number;
}

interface ApiResponse {
  summary: {
    totalRuns: number;
    periodRuns: number;
    prevPeriodRuns: number;
    avgYield: number;
    avgYieldPeriod: number;
    totalInputQtyPeriod: number;
    totalOutputQtyPeriod: number;
    totalByProductQtyPeriod: number;
  };
  yieldTrend: YieldPoint[];
  topInputs: TopItem[];
  topOutputs: TopItem[];
  bestYield: YieldRun[];
  worstYield: YieldRun[];
  loadedHpp: {
    perProduct: PerProduct[];
    totalMaterialCost: number;
    totalCostInputSide: number;
    totalCostOutputSide: number;
    totalByproductValue: number;
    totalLoadedHpp: number;
    avgLoadedHppPerKg: number | null;
    runsWithHppCount: number;
  };
}

interface Props {
  startDate: string;
  endDate: string;
}

const fmtShortDate = (d: string) => formatDate(d, 'short');

function TopItemList({ title, hint, items, icon, tone }: { title: string; hint: string; items: TopItem[]; icon: typeof Factory; tone: string }) {
  const { t } = useTranslation('dashboard');
  const max = items.length > 0 ? Math.max(...items.map((i) => i.quantity)) : 1;
  return (
    <WidgetCard title={title} description={hint} icon={icon} isEmpty={items.length === 0} emptyText={t('productionDeepDive.topEmpty')} minHeight={90}>
      <ul className="space-y-2">
        {items.map((it) => (
          <li key={it.id}>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-xs text-foreground">{it.name}</span>
              <span className="num shrink-0 text-xs font-medium text-muted-foreground">{formatNumber(it.quantity)} {it.unit}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-sm bg-muted" aria-hidden>
              <div className={cn('h-full rounded-sm', tone)} style={{ width: `${(it.quantity / max) * 100}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </WidgetCard>
  );
}

function YieldRankList({ title, runs, best }: { title: string; runs: YieldRun[]; best: boolean }) {
  const { t } = useTranslation('dashboard');
  return (
    <WidgetCard title={title} icon={best ? TrendingUp : TrendingDown} isEmpty={runs.length === 0} emptyText={t('productionDeepDive.yieldEmpty')} minHeight={90}>
      <ul className="divide-y divide-border">
        {runs.slice(0, 5).map((r) => (
          <li key={r.runNumber} className="flex items-center justify-between py-1.5">
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-xs text-foreground">{r.runNumber}</p>
              <p className="text-[11px] text-muted-foreground">{formatDate(r.date, 'short')}</p>
            </div>
            <span className={cn('num text-xs font-semibold', best ? 'text-success-text' : 'text-danger-text')}>{formatNumber(r.yieldPct, { decimals: 1 })}%</span>
          </li>
        ))}
      </ul>
    </WidgetCard>
  );
}

export default function ProductionDeepDive({ startDate, endDate }: Props) {
  const { t } = useTranslation('dashboard');
  const animate = useChartAnimation();
  const { data, isLoading, isError, refetch } = useQuery<ApiResponse>({
    queryKey: ['dashboard-production-deep-dive', startDate, endDate],
    queryFn: async () => (await api.get('/inventory/dashboard/production', { params: { startDate, endDate } })).data,
  });

  if (isLoading || isError || !data) {
    return <WidgetCard title={t('productionDeepDive.title')} icon={Factory} isLoading={isLoading} isError={isError} onRetry={() => void refetch()} minHeight={420} />;
  }

  const s = data.summary;
  const lh = data.loadedHpp;
  const periodDelta = s.prevPeriodRuns > 0 ? +(((s.periodRuns - s.prevPeriodRuns) / s.prevPeriodRuns) * 100).toFixed(1) : null;
  const runDelta: StatDelta | undefined =
    periodDelta === null
      ? undefined
      : { value: `${periodDelta >= 0 ? '+' : ''}${formatPercentPoints(periodDelta)}`, direction: periodDelta > 0 ? 'up' : periodDelta < 0 ? 'down' : 'flat', label: t('productionDeepDive.vsPrevious') };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StatCard
          label={t('productionDeepDive.periodRuns')}
          value={formatNumber(s.periodRuns)}
          icon={Factory}
          delta={runDelta}
          hint={periodDelta === null ? t('productionDeepDive.noPrevious') : undefined}
        />
        <StatCard
          label={t('productionDeepDive.inputQty')}
          value={`${formatNumber(s.totalInputQtyPeriod)} Kg`}
          icon={ArrowDownToLine}
          hint={t('productionDeepDive.inputHint')}
        />
        <StatCard
          label={t('productionDeepDive.outputQty')}
          value={`${formatNumber(s.totalOutputQtyPeriod)} Kg`}
          icon={ArrowUpFromLine}
          hint={s.totalByProductQtyPeriod > 0 ? t('productionDeepDive.byproductHint', { qty: formatNumber(s.totalByProductQtyPeriod) }) : t('productionDeepDive.noByproduct')}
        />
        <StatCard
          label={t('productionDeepDive.avgYield')}
          value={`${formatNumber(s.avgYieldPeriod, { decimals: 1 })}%`}
          icon={TrendingUp}
          hint={t('productionDeepDive.historical', { value: formatNumber(s.avgYield, { decimals: 1 }) })}
        />
      </div>

      <WidgetCard
        title={t('productionDeepDive.trendTitle')}
        description={t('productionDeepDive.trendDescription')}
        icon={TrendingUp}
        isEmpty={data.yieldTrend.length === 0}
        emptyText={t('productionDeepDive.trendEmpty')}
        minHeight={200}
      >
        <ChartFrame
          height={200}
          summary={t('productionDeepDive.trendSummary', { count: data.yieldTrend.length, avg: formatNumber(s.avgYieldPeriod, { decimals: 1 }) })}
          table={{
            caption: t('productionDeepDive.trendCaption'),
            columns: [t('widgetsShared.date'), t('productionDeepDive.yieldPct'), t('productionDeepDive.runCount')],
            rows: data.yieldTrend.map((p) => [fmtShortDate(p.date), formatNumber(p.avgYield, { decimals: 2 }), String(p.count)]),
          }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data.yieldTrend} margin={{ top: 5, right: 10, left: -12, bottom: 5 }} accessibilityLayer={false}>
              <CartesianGrid strokeDasharray="3 3" stroke={GRID_STROKE} vertical={false} />
              <XAxis dataKey="date" tick={AXIS_TICK} tickLine={false} axisLine={false} tickFormatter={fmtShortDate} />
              <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} unit="%" />
              <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v) => `${formatNumber(Number(v), { decimals: 2 })}%`} labelFormatter={(d) => formatDate(String(d))} />
              <Line type="monotone" dataKey="avgYield" stroke="var(--chart-2)" strokeWidth={2} dot={{ r: 3, fill: 'var(--chart-2)' }} isAnimationActive={animate} />
            </LineChart>
          </ResponsiveContainer>
        </ChartFrame>
      </WidgetCard>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <TopItemList title={t('productionDeepDive.topInput')} hint={t('productionDeepDive.topInputHint')} items={data.topInputs} icon={ArrowDownToLine} tone="bg-chart-2" />
        <TopItemList title={t('productionDeepDive.topOutput')} hint={t('productionDeepDive.topOutputHint')} items={data.topOutputs} icon={ArrowUpFromLine} tone="bg-chart-3" />
        <YieldRankList title={t('productionDeepDive.bestYield')} runs={data.bestYield} best />
        <YieldRankList title={t('productionDeepDive.worstYield')} runs={data.worstYield} best={false} />
      </div>

      {lh.runsWithHppCount > 0 && (
        <WidgetCard
          title={t('productionDeepDive.loadedTitle')}
          description={t('productionDeepDive.loadedDescription', { count: lh.runsWithHppCount })}
          icon={Calculator}
        >
          <dl className="mb-4 grid grid-cols-2 gap-2 lg:grid-cols-5">
            {([
              ['material', t('productionDeepDive.material'), lh.totalMaterialCost, ''],
              ['input', t('productionDeepDive.inputCost'), lh.totalCostInputSide, '+ '],
              ['output', t('productionDeepDive.outputCost'), lh.totalCostOutputSide, '+ '],
              ['byproduct', t('productionDeepDive.byproductNrv'), lh.totalByproductValue, '- '],
              ['net', t('productionDeepDive.netHpp'), lh.totalLoadedHpp, '= '],
            ] as const).map(([id, k, v, sign]) => (
              <div key={id} className={cn('rounded-md border px-2.5 py-2', id === 'net' ? 'border-border-strong bg-muted' : 'border-border')}>
                <dt className="text-[11px] uppercase tracking-wide text-muted-foreground">{k}</dt>
                <dd className={cn('num mt-0.5 text-xs text-foreground', id === 'net' ? 'text-sm font-semibold' : 'font-medium')}>
                  {sign}
                  {formatRupiah(v)}
                </dd>
              </div>
            ))}
          </dl>
          {lh.perProduct.length > 0 && (
            <MiniTable
              caption={t('productionDeepDive.perProductCaption')}
              rows={lh.perProduct}
              rowKey={(p) => p.itemId}
              columns={[
                { key: 'name', label: t('productionDeepDive.mainProduct') },
                { key: 'qty', label: t('productionDeepDive.outputQtyCol'), numeric: true },
                { key: 'avg', label: t('productionDeepDive.avgHppKg'), numeric: true },
                { key: 'last', label: t('productionDeepDive.lastHpp'), numeric: true, hideOnMobile: true },
              ]}
              cell={(p, k) => {
                switch (k) {
                  case 'name':
                    return (
                      <div>
                        <p className="font-medium">{p.itemName}</p>
                        <p className="font-mono text-[11px] text-muted-foreground">{p.itemCode} - {t('productionDeepDive.runs', { count: p.runs })}</p>
                      </div>
                    );
                  case 'qty':
                    return `${formatNumber(p.totalQty)} ${p.unit}`;
                  case 'avg':
                    return <span className="font-semibold">{formatRupiah(p.avgComputedHpp, { decimals: 2 })}</span>;
                  default:
                    return formatRupiah(p.latestComputedHpp, { decimals: 2 });
                }
              }}
            />
          )}
        </WidgetCard>
      )}
    </div>
  );
}
