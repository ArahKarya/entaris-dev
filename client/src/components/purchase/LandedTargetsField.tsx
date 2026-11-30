/**
 * STT picker of a cross-Supplier landed-cost line (E5-R14): STT lines of any Supplier received on
 * or before the invoice date (GET /goods-receipts/landed-targets), the spread basis (DPP or QTY)
 * and a preview of each target's share as the server will post it.
 */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import api from '@/lib/api';
import { formatDate, formatNumber, formatRupiah, toNumber } from '@/lib/format';
import { useDebounce } from '@/hooks/useDebounce';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ChoiceCards } from '@/components/inventory/master-data-kit';
import {
  landedBasisOf,
  resolveTargets,
  targetWeight,
  toggleLandedTarget,
  type LandedBasis,
  type LandedTargetOption,
  type LandedTargetRef,
} from './landed-targets';

const PICKER_LIMIT = 50;

export interface LandedTargetsPatch {
  landedTargets?: LandedTargetRef[];
  landedBasis?: LandedBasis;
}

interface LandedTargetsFieldProps {
  itemId: string;
  n: number;
  /** Invoice date (YYYY-MM-DD): only STTs received on or before it can take the cost. */
  invoiceDate: string;
  targets: readonly LandedTargetRef[];
  basis?: LandedBasis | null;
  /** STT lines billed by this invoice itself: they take landed cost without targets. */
  excludeIds: ReadonlySet<string>;
  /** Share per target (planLandedCost.targetShares); null while it cannot be spread. */
  shares: readonly number[] | null;
  onChange: (patch: LandedTargetsPatch) => void;
}

const qty = (v: string | number) => formatNumber(toNumber(v) ?? 0, { maxDecimals: 3 });

export function LandedTargetsField({ itemId, n, invoiceDate, targets, basis, excludeIds, shares, onChange }: LandedTargetsFieldProps) {
  const { t } = useTranslation('purchasing');
  const [search, setSearch] = useState('');
  const term = useDebounce(search.trim(), 300);
  const current = landedBasisOf({ landedBasis: basis });
  const { data: options, isFetching, isError } = useQuery({
    queryKey: ['landed-targets', invoiceDate, term],
    queryFn: async (): Promise<LandedTargetOption[]> => {
      const res = await api.get('/goods-receipts/landed-targets', {
        params: { date: invoiceDate, limit: PICKER_LIMIT, ...(term ? { search: term } : {}) },
      });
      return res.data.data ?? [];
    },
    enabled: !!invoiceDate,
  });

  // Targets carried over from a queued payload know only their id until the list shows them.
  useEffect(() => {
    if (!options) return;
    const resolved = resolveTargets(targets, options);
    if (resolved) onChange({ landedTargets: resolved });
  }, [options, targets, onChange]);

  const picked = new Set(targets.map((x) => x.goodsReceiptItemId));
  const listed = (options ?? []).filter((o) => !excludeIds.has(o.goodsReceiptItemId));
  const pick = (option: LandedTargetOption) => onChange({ landedTargets: toggleLandedTarget(targets, option) });
  const remove = (id: string) => onChange({ landedTargets: targets.filter((x) => x.goodsReceiptItemId !== id) });
  const listId = `pi-landed-targets-${itemId}`;

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/40 p-3">
      <ChoiceCards<LandedBasis>
        label={t('landedTargets.basisRow', { n })}
        value={current}
        onChange={(v) => onChange({ landedBasis: v })}
        options={[
          { value: 'DPP', label: t('landedTargets.basisDpp'), hint: t('landedTargets.basisDppHint') },
          { value: 'QTY', label: t('landedTargets.basisQty'), hint: t('landedTargets.basisQtyHint') },
        ]}
      />

      <div className="space-y-1.5">
        <label htmlFor={`${listId}-search`} className="text-xs font-medium text-muted-foreground">
          {t('landedTargets.searchLabel')}
        </label>
        <Input
          id={`${listId}-search`}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('landedTargets.searchPlaceholder')}
        />
        <ul aria-label={t('landedTargets.listLabel', { n })} aria-busy={isFetching} className="max-h-48 space-y-1 overflow-y-auto pr-1">
          {listed.map((o) => (
            <li key={o.goodsReceiptItemId}>
              <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded bg-card px-2 py-1.5 text-xs text-foreground hover:bg-accent sm:min-h-0">
                <Checkbox className="mt-0.5" checked={picked.has(o.goodsReceiptItemId)} onCheckedChange={() => pick(o)} />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block font-medium">
                    {t('landedTargets.option', {
                      number: o.sttNumber,
                      date: formatDate(o.date),
                      supplier: o.supplier?.name ?? '—',
                    })}
                  </span>
                  <span className="block text-muted-foreground">
                    {t('landedTargets.optionLine', {
                      item: o.itemName,
                      qty: qty(o.quantity),
                      unit: o.unit,
                      value: formatRupiah(toNumber(o.value) ?? 0),
                    })}
                  </span>
                  {(toNumber(o.landedCarried) ?? 0) !== 0 && (
                    <span className="block text-muted-foreground">
                      {t('landedTargets.carried', { amount: formatRupiah(toNumber(o.landedCarried) ?? 0) })}
                    </span>
                  )}
                </span>
              </label>
            </li>
          ))}
        </ul>
        {isError && <p className="text-xs text-danger-text">{t('landedTargets.loadError')}</p>}
        {!isError && options && listed.length === 0 && <p className="text-xs text-muted-foreground">{t('landedTargets.empty')}</p>}
      </div>

      <TargetPreview targets={targets} basis={current} shares={shares} onRemove={remove} n={n} />
    </div>
  );
}

interface TargetPreviewProps {
  targets: readonly LandedTargetRef[];
  basis: LandedBasis;
  shares: readonly number[] | null;
  onRemove: (id: string) => void;
  n: number;
}

/** The picked targets with their weight and share (planLandedCost.targetShares). */
function TargetPreview({ targets, basis, shares, onRemove, n }: TargetPreviewProps) {
  const { t } = useTranslation('purchasing');
  if (targets.length === 0) {
    return <p className="text-xs font-medium text-danger-text" role="status">{t('landedTargets.noneSelected')}</p>;
  }
  return (
    <div className="space-y-1" aria-live="polite">
      <p className="text-xs font-semibold text-muted-foreground">{t('landedTargets.previewTitle', { n })}</p>
      <ul className="divide-y divide-border rounded border border-border bg-card text-xs">
        {targets.map((x, j) => {
          const weight = targetWeight(x, basis);
          const share = shares?.[j];
          return (
            <li key={x.goodsReceiptItemId} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-2 py-1.5">
              <span className="min-w-0 flex-1">
                <span className="font-mono">{x.sttNumber ?? t('landedTargets.unresolved')}</span>
                {x.supplier?.name && <span className="text-muted-foreground"> · {x.supplier.name}</span>}
                {x.itemName && <span className="block text-muted-foreground">{x.itemName}</span>}
              </span>
              <span className="num text-muted-foreground">
                {weight === null ? '—' : basis === 'QTY' ? `${qty(weight)} ${x.unit ?? ''}` : formatRupiah(weight)}
              </span>
              <span className="num font-semibold text-foreground">{share == null ? '—' : formatRupiah(share)}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-danger-text"
                onClick={() => onRemove(x.goodsReceiptItemId)}
                aria-label={t('landedTargets.remove', { number: x.sttNumber ?? x.goodsReceiptItemId })}
              >
                <X aria-hidden />
              </Button>
            </li>
          );
        })}
      </ul>
      {shares === null && (
        <p className="text-xs font-medium text-danger-text">
          {targets.some((x) => targetWeight(x, basis) === null) ? t('landedTargets.unresolvedHint') : t('landedTargets.noBasis')}
        </p>
      )}
    </div>
  );
}
