/** Cost components, HPP / yield summaries, process picker and admin override of the production run dialog. */
import { Plus, Trash2, Calculator } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NumberInput } from '@/components/ui/number-input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Field } from '@/components/shared';
import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';
import { LOCALE, formatPercentPoints, formatRupiah, formatUnitCost } from '@/lib/format';
import type { LineCheck } from '@/hooks/useLineCheck';
import { type CostLine, type CostStandard } from './run-form-utils';

const NONE = '__none';

interface CostSectionProps {
  title: string;
  hint: string;
  rows: { c: CostLine; idx: number }[];
  standards: CostStandard[];
  usedStandardIds: Set<string>;
  onAdd: () => void;
  onRemove: (idx: number) => void;
  /** React key of a line (useRowKeys). */
  rowKey: (idx: number) => number;
  onUpdate: (idx: number, patch: Partial<CostLine>) => void;
  onPickStandard: (idx: number, standardId: string) => void;
  computeTotal: (c: CostLine) => number;
  /** production.cost_adhoc: may enter a cost line without a standard (E6-R6). */
  canAdhoc: boolean;
  /** Of `rows`, by their place in this section. */
  check: LineCheck<CostSectionProps['rows'][number], 'description' | 'rate'>;
}

export function RunCostSection({
  title, hint, rows, standards, usedStandardIds, onAdd, onRemove, rowKey, onUpdate, onPickStandard, computeTotal, canAdhoc, check,
}: CostSectionProps) {
  const { t } = useTranslation('production');
  const sectionTotal = rows.reduce((s, { c }) => s + computeTotal(c), 0);
  // With every standard used, "Tambah Biaya" stays enabled only for an ad-hoc line, which needs the right.
  // Only offered standards count as used: a stored line on a standard since switched off or out of
  // scope is not in the list and must not hide a free one.
  const hasMoreStandards = standards.some((s) => !usedStandardIds.has(s.id));
  return (
    <section aria-label={title}>
      <div className="mb-2 flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wide text-foreground">{title}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
        </div>
        <Button type="button" variant="ghost" size="sm" className="shrink-0" onClick={onAdd} disabled={!canAdhoc && !hasMoreStandards}>
          <Plus aria-hidden /> {t('runCostSections.addCost')}
        </Button>
      </div>
      {rows.length > 0 && (
        <div className="space-y-2">
          {rows.map(({ c, idx }, place) => {
            // Standards used on another row are hidden; this row keeps its own pick.
            const available = standards.filter((s) => !usedStandardIds.has(s.id) || s.id === c.standardId);
            // The server costs a standard line at the standard's rate, side and basis; a line without
            // one is ad hoc and editable only with production.cost_adhoc (a stored one can be removed).
            const locked = !!c.standardId || !canAdhoc;
            return (
              <div key={rowKey(idx)} className="space-y-2 rounded-lg border border-border bg-muted/40 p-3">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_9rem_auto]">
                  <div className="col-span-2 min-w-0 sm:col-span-1">
                    <Select value={c.standardId || (canAdhoc ? NONE : '')} onValueChange={(v) => onPickStandard(idx, v === NONE ? '' : v)}>
                      <SelectTrigger aria-label={t('runCostSections.standardAria', { title, n: idx + 1 })} aria-invalid={(!canAdhoc && check.isMissing(place, 'description')) || undefined}>
                        <SelectValue placeholder={t('runCostSections.pickStandard')} />
                      </SelectTrigger>
                      <SelectContent>
                        {canAdhoc && <SelectItem value={NONE}>{t('runCostSections.manualEntry')}</SelectItem>}
                        {available.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            {t('runCostSections.standardOption', { name: s.name, rate: Number(s.defaultRate) })}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <Select value={c.basis} disabled={locked} onValueChange={(v) => onUpdate(idx, { basis: v as CostLine['basis'] })}>
                    <SelectTrigger aria-label={t('runCostSections.basisAria', { title, n: idx + 1 })}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="InputQty">{t('runCostSections.basisInputQty')}</SelectItem>
                      <SelectItem value="OutputQty">{t('runCostSections.basisOutputQty')}</SelectItem>
                      <SelectItem value="Fixed">{t('runCostSections.basisFixed')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button type="button" variant="ghost" size="icon-touch" className="text-muted-foreground hover:text-danger-text" onClick={() => onRemove(idx)} aria-label={t('runCostSections.removeAria', { title, n: idx + 1 })}>
                    <Trash2 aria-hidden />
                  </Button>
                </div>
                <div className="grid grid-cols-[minmax(0,1fr)_7rem] items-center gap-2">
                  <Input
                    value={c.description}
                    onChange={(e) => onUpdate(idx, { description: e.target.value })}
                    disabled={!c.standardId && !canAdhoc}
                    placeholder={t('runCostSections.descriptionPlaceholder')}
                    aria-label={t('runCostSections.descriptionAria', { title, n: idx + 1 })}
                    aria-invalid={check.isMissing(place, 'description') || undefined}
                  />
                  <NumberInput
                    step="0.0001"
                    value={c.rate}
                    onChange={(e) => onUpdate(idx, { rate: e.target.value })}
                    disabled={locked}
                    title={c.standardId ? t('runCostSections.rateFromStandard') : undefined}
                    placeholder={t('runCostSections.ratePlaceholder')}
                    aria-label={t('runCostSections.rateAria', { title, n: idx + 1 })}
                    aria-invalid={check.isMissing(place, 'rate') || undefined}
                    className="h-10 text-right font-mono tabular-nums"
                  />
                  <span className="col-span-2 text-right font-mono text-xs tabular-nums text-muted-foreground">
                    = {formatRupiah(computeTotal(c))}
                  </span>
                </div>
              </div>
            );
          })}
          <div className="pr-1 text-right font-mono text-xs tabular-nums text-muted-foreground">
            {t('runCostSections.subtotal')} <span className="font-semibold text-foreground">{formatRupiah(sectionTotal)}</span>
          </div>
        </div>
      )}
      {!hasMoreStandards && standards.length > 0 && rows.length > 0 && (
        <p className="mt-1.5 text-xs text-muted-foreground">
          {t(canAdhoc ? 'runCostSections.allStandardsUsed' : 'runCostSections.allStandardsUsedNoAdhoc')}
        </p>
      )}
    </section>
  );
}

interface HppSummaryProps {
  materialCost: number;
  costInputSide: number;
  costOutputSide: number;
  byproductValue: number;
  mainOutputQty: number;
  previewHpp: number;
  hasOverride: boolean;
  autoHpp: number;
  hppOverride: string;
  onHppOverride: (v: string) => void;
  /** production.hpp_override: may set the HPP by hand (E6-R7). A stored override stays removable without it. */
  canOverride: boolean;
  /** The run values its main outputs by hand (override or typed price): the reason is required. */
  manualValuation: boolean;
  reason: string;
  onReason: (v: string) => void;
}

export function RunHppSummary(p: HppSummaryProps) {
  const { t } = useTranslation('production');
  const row = (label: string, value: number) => (
    <>
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-mono tabular-nums text-foreground">{formatRupiah(value)}</span>
    </>
  );
  return (
    <section aria-label={t('runCostSections.hppLoadedAria')} className="space-y-1.5 rounded-lg border border-success/30 bg-success-subtle px-4 py-3">
      <div className="mb-1 flex items-center gap-1.5">
        <Calculator className="size-3.5 text-success-text" aria-hidden />
        <h3 className="text-xs font-bold uppercase tracking-wide text-success-text">{t('runCostSections.hppLoadedHeading')}</h3>
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
        {row(t('runCostSections.materialCost'), p.materialCost)}
        {row(t('runCostSections.inputSideCost'), p.costInputSide)}
        {row(t('runCostSections.outputSideCost'), p.costOutputSide)}
        {row(t('runCostSections.byProductValue'), p.byproductValue)}
      </div>
      <div className="flex items-baseline justify-between gap-2 border-t border-success/30 pt-1.5">
        <span className="text-xs text-success-text">
          {t('runCostSections.hppPerKgMain', { qty: p.mainOutputQty.toLocaleString(LOCALE, { maximumFractionDigits: 3 }) })}
        </span>
        <span className="font-mono text-base font-bold tabular-nums text-success-text">{formatUnitCost(p.previewHpp)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <div className="flex min-h-9 items-center gap-2">
          <Checkbox
            id="run-hpp-override"
            checked={p.hasOverride}
            disabled={!p.canOverride && !p.hasOverride}
            onCheckedChange={(v) => p.onHppOverride(v === true ? String(p.autoHpp.toFixed(4)) : '')}
          />
          <Label htmlFor="run-hpp-override" className="cursor-pointer text-xs font-normal text-muted-foreground">
            {t('runCostSections.overrideHpp')}
          </Label>
        </div>
        {p.hasOverride && (
          <NumberInput
            step="0.0001"
            value={p.hppOverride}
            onChange={(e) => p.onHppOverride(e.target.value)}
            placeholder={t('runCostSections.overridePlaceholder')}
            aria-label={t('runCostSections.overrideAria')}
            className="h-9 w-40 text-right font-mono tabular-nums"
          />
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {p.canOverride ? t('runCostSections.hppManualHint') : t('runCostSections.hppOverrideNoRight')}
      </p>
      {p.manualValuation && (
        <Field label={t('runCostSections.hppReason')} required>
          <Textarea
            value={p.reason}
            onChange={(e) => p.onReason(e.target.value)}
            placeholder={t('runCostSections.hppReasonPlaceholder')}
            rows={2}
            maxLength={500}
          />
        </Field>
      )}
    </section>
  );
}

interface YieldSummaryProps {
  yieldPct: number;
  /** Main output and input in kg (lines in a mass unit only). */
  mainOutputKg: number;
  inputKg: number;
  hasByproduct: boolean;
}

export function RunYieldSummary({ yieldPct, mainOutputKg, inputKg, hasByproduct }: YieldSummaryProps) {
  const { t } = useTranslation('production');
  return (
    <p role="status" className="rounded-lg bg-info-subtle px-4 py-3 text-sm text-info-text">
      <span className="font-semibold">{t('runCostSections.yieldLabel')} </span>
      {formatPercentPoints(yieldPct)}
      <span className="ml-1">
        ({mainOutputKg.toLocaleString(LOCALE, { maximumFractionDigits: 3 })}
        {' / '}
        {inputKg.toLocaleString(LOCALE, { maximumFractionDigits: 3 })} kg)
      </span>
      {hasByproduct && <span className="ml-2 text-xs text-warning-text">{t('runCostSections.byProductExcluded')}</span>}
    </p>
  );
}

interface ProcessPickerProps {
  processes: { id: string; name: string; description: string | null }[];
  selectedIds: string[];
  onToggle: (id: string) => void;
}

export function RunProcessPicker({ processes, selectedIds, onToggle }: ProcessPickerProps) {
  const { t } = useTranslation('production');
  return (
    <section aria-labelledby="run-process-heading">
      <div className="mb-1.5 flex items-center justify-between">
        <h3 id="run-process-heading" className="text-xs font-bold uppercase tracking-wide text-foreground">{t('runCostSections.processHeading')}</h3>
        <span className="text-xs text-muted-foreground">
          {selectedIds.length > 0 ? t('runCostSections.processSelected', { count: selectedIds.length }) : t('runCostSections.processOptional')}
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        {processes.map((p) => {
          const active = selectedIds.includes(p.id);
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={active}
              onClick={() => onToggle(p.id)}
              title={p.description || undefined}
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors md:min-h-9',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                active
                  ? 'border-primary bg-primary-subtle text-primary-subtle-foreground'
                  : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              <span className={cn('inline-block size-1.5 rounded-full', active ? 'bg-primary' : 'bg-muted-foreground/50')} aria-hidden />
              {p.name}
            </button>
          );
        })}
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">
        {t('runCostSections.processHint')}{' '}
        <span className="font-semibold">{t('runCostSections.processMasterTab')}</span>.
      </p>
    </section>
  );
}

interface NegativeStockProps {
  allow: boolean;
  reason: string;
  onAllow: (v: boolean) => void;
  onReason: (v: string) => void;
}

export function RunNegativeStockOverride({ allow, reason, onAllow, onReason }: NegativeStockProps) {
  const { t } = useTranslation('production');
  return (
    <section aria-label={t('runCostSections.negativeStockAria')} className="space-y-3 rounded-lg border border-warning/30 bg-warning-subtle/40 p-3">
      <div className="flex items-start gap-2">
        <Checkbox id="run-negative-stock" checked={allow} onCheckedChange={(v) => onAllow(v === true)} className="mt-0.5" />
        <Label htmlFor="run-negative-stock" className="block cursor-pointer text-xs font-normal leading-snug text-foreground">
          <strong>{t('runCostSections.adminOverride')}</strong> {t('runCostSections.allowNegativeStock')}
          <span className="mt-0.5 block text-xs text-warning-text">
            {t('runCostSections.negativeStockHint')}
          </span>
        </Label>
      </div>
      {allow && (
        <Field label={t('runCostSections.bypassReason')} required>
          <Textarea
            value={reason}
            onChange={(e) => onReason(e.target.value)}
            placeholder={t('runCostSections.bypassReasonPlaceholder')}
            rows={2}
          />
        </Field>
      )}
    </section>
  );
}
