/**
 * Line editor for the purchase invoice form: one responsive card per line
 * (bahan baku with timbangan, or jasa/biaya). Presentational only — all state
 * and calculations stay in PurchaseInvoiceModal.
 */
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { NumberInput } from '@/components/ui/number-input';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { formatNumber, formatRupiah } from '@/lib/format';
import { cn } from '@/lib/utils';
import { OptionPicker, type PickerOption } from '@/components/purchase-cash/OptionPicker';
import { WarehouseField } from '@/components/purchase-cash/WarehouseField';
import { ChoiceCards } from '@/components/inventory/master-data-kit';
import type { BillingMode, InvoiceItem, LineCalc } from './invoice-item';
import { accountAllowed, type LandedPlan } from './invoice-line-accounts';
import { billingModeOf, partialClosesLine, receiptBillingIssue } from './receipt-billing';
import { usesLandedTargets } from './landed-targets';
import { LandedTargetsField } from './LandedTargetsField';
import { asksTreatment } from './purchase-vat';
import { usePurchaseVat } from './usePurchaseVat';
import { VatTreatmentPicker } from './VatTreatmentPicker';

interface InventoryOption {
  id: string;
  code?: string;
  name: string;
}

interface InvoiceLineEditorProps {
  items: InvoiceItem[];
  lineCalcs: LineCalc[];
  inventoryItems: InventoryOption[] | undefined;
  onUpdate: (index: number, field: keyof InvoiceItem, value: string | number | boolean) => void;
  /** Several fields of one line at once (the landed-cost target fields, E5-R14). */
  onPatch: (index: number, patch: Partial<InvoiceItem>) => void;
  /** Invoice date (YYYY-MM-DD): landed-cost targets must be received on or before it. */
  invoiceDate: string;
  onSelectInventory: (index: number, inventoryId: string) => void;
  onRemove: (index: number) => void;
  onAddMaterial: () => void;
  onAddService: () => void;
  /** Accounts a line without item may take (GET /coa/flat?rule=purchase_line, purchase_asset_line); null while loading. */
  accountOptions: PickerOption[] | null;
  /** Those of them a line buys a fixed asset with (E8-R4). */
  assetAccountIds?: ReadonlySet<string>;
  /** Kinds and landed-cost shares of the lines (planLandedCost). */
  landed: Pick<LandedPlan, 'hasReceipt' | 'kinds' | 'shares' | 'targetShares'>;
}

const numCls = 'num h-10 text-right md:h-9';

function Cell({
  label,
  htmlFor,
  className,
  children,
}: {
  label: string;
  htmlFor: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1', className)}>
      <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  );
}

export function InvoiceLineEditor({
  items,
  lineCalcs,
  inventoryItems,
  onUpdate,
  onPatch,
  invoiceDate,
  onSelectInventory,
  onRemove,
  onAddMaterial,
  onAddService,
  accountOptions,
  assetAccountIds,
  landed,
}: InvoiceLineEditorProps) {
  const { t } = useTranslation('purchasing');
  const { t: tv } = useTranslation('vat');
  const vat = usePurchaseVat(invoiceDate);
  const allowedIds = accountOptions ? new Set(accountOptions.map((o) => o.value)) : null;
  const clampPct = (v: string) => Math.max(0, Math.min(100, Number(v)));
  const ownReceiptLines = new Set(items.flatMap((i) => (i.goodsReceiptItemId ? [i.goodsReceiptItemId] : [])));
  return (
    <section aria-labelledby="pi-items-title" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="pi-items-title" className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('lineEditor.title')}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" className="h-11 sm:h-8" onClick={onAddMaterial}>
            <Plus aria-hidden /> {t('lineEditor.addMaterial')}
          </Button>
          <Button type="button" variant="outline" size="sm" className="h-11 sm:h-8" onClick={onAddService}>
            <Plus aria-hidden /> {t('lineEditor.addService')}
          </Button>
        </div>
      </div>

      <ul className="space-y-3">
        {items.map((item, idx) => {
          const calc = lineCalcs[idx];
          const isService = item.itemType === 'service';
          // A line from an STT keeps the STT's item and warehouse; the server refuses others (E5-R11).
          const fromStt = !!item.goodsReceiptItemId;
          const n = idx + 1;
          const k = item.id;
          const kind = landed.kinds[idx];
          // A service, or goods by name only: booked to its own account or spread as landed cost (E5-R10).
          const needsAccount = (kind === 'account' || kind === 'landed') && (isService || item.itemName.trim().length > 0);
          const share = landed.shares[idx];
          // The server refuses PPh on such a line, and PPN until the VAT status is set; a value entered before the account was picked can still be cleared.
          const buysAsset = kind === 'account' && !!assetAccountIds?.has(item.accountId);
          return (
            <li
              key={k}
              aria-label={t(isService ? 'lineEditor.serviceRow' : 'lineEditor.materialRow', { n })}
              className={cn(
                'space-y-3 rounded-xl border p-3',
                isService ? 'border-success/40 bg-success-subtle/40' : 'border-border bg-card',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 text-xs font-semibold uppercase',
                    isService ? 'bg-success-subtle text-success-text' : 'bg-info-subtle text-info-text',
                  )}
                >
                  {isService ? t('lineEditor.service') : t('lineEditor.material')} #{n}
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">{t('lineEditor.finalPrice')}</span>
                  <span className="num text-sm font-bold text-foreground">{formatRupiah(calc.hargaAkhir)}</span>
                  {items.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-touch"
                      className="text-muted-foreground hover:text-danger-text md:size-9"
                      onClick={() => onRemove(idx)}
                      aria-label={t('lineEditor.removeRow', { n })}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {isService ? (
                  <Cell label={t('lineEditor.serviceName')} htmlFor={`pi-name-${k}`}>
                    <Input
                      id={`pi-name-${k}`}
                      value={item.itemName}
                      onChange={(e) => onUpdate(idx, 'itemName', e.target.value)}
                      placeholder={t('lineEditor.serviceNamePlaceholder')}
                    />
                  </Cell>
                ) : (
                  <Cell label={t('lineEditor.itemType')} htmlFor={`pi-inv-${k}`}>
                    <OptionPicker
                      id={`pi-inv-${k}`}
                      value={item.inventoryItemId}
                      onChange={(v) => onSelectInventory(idx, v)}
                      disabled={fromStt}
                      placeholder={t('lineEditor.pickFromStock')}
                      emptyLabel={t('lineEditor.pickFromStock')}
                      options={(inventoryItems ?? []).map((inv) => ({
                        value: inv.id,
                        label: inv.code ? `${inv.code} · ${inv.name}` : inv.name,
                      }))}
                    />
                    {fromStt && <p className="text-xs text-muted-foreground">{t('lineEditor.fromSttLocked')}</p>}
                    {fromStt && share !== null && share !== 0 && (
                      <p className="text-xs text-muted-foreground">
                        {t('lineEditor.landedShare', { amount: formatRupiah(share) })}
                      </p>
                    )}
                    {!item.inventoryItemId && !fromStt && (
                      <Input
                        aria-label={t('lineEditor.manualNameRow', { n })}
                        value={item.itemName}
                        onChange={(e) => onUpdate(idx, 'itemName', e.target.value)}
                        placeholder={t('lineEditor.manualNamePlaceholder')}
                      />
                    )}
                  </Cell>
                )}
                {!isService && (
                  <Cell label={t('lineEditor.targetWarehouse')} htmlFor={`pi-wh-${k}`}>
                    <WarehouseField
                      id={`pi-wh-${k}`}
                      value={item.warehouseId}
                      onChange={(v) => onUpdate(idx, 'warehouseId', v)}
                      disabled={fromStt}
                      placeholder={t('lineEditor.pickWarehouse')}
                    />
                  </Cell>
                )}
                <Cell label={t('lineEditor.vehicleNo')} htmlFor={`pi-car-${k}`}>
                  <Input
                    id={`pi-car-${k}`}
                    value={item.nomorMobil}
                    onChange={(e) => onUpdate(idx, 'nomorMobil', e.target.value)}
                    placeholder={isService ? '—' : 'B 1234 ABC'}
                    className="font-mono uppercase placeholder:normal-case"
                  />
                </Cell>
                <Cell label={isService ? t('lineEditor.notes') : t('lineEditor.quality')} htmlFor={`pi-note-${k}`}>
                  {isService ? (
                    <Input
                      id={`pi-note-${k}`}
                      value={item.description}
                      onChange={(e) => onUpdate(idx, 'description', e.target.value)}
                      placeholder={t('lineEditor.notesPlaceholder')}
                    />
                  ) : (
                    <Input
                      id={`pi-note-${k}`}
                      value={item.kualitas}
                      onChange={(e) => onUpdate(idx, 'kualitas', e.target.value)}
                      placeholder={t('lineEditor.qualityPlaceholder')}
                    />
                  )}
                </Cell>
              </div>

              {fromStt && !isService && (
                <ReceiptBillingField item={item} n={n} onMode={(mode) => onUpdate(idx, 'billingMode', mode)} />
              )}

              {needsAccount && (
                <LineAccountField
                  item={item}
                  n={n}
                  landedCost={kind === 'landed'}
                  hasReceipt={landed.hasReceipt}
                  accountOptions={accountOptions}
                  buysAsset={buysAsset}
                  vatStatusUnset={vat.regime === 'UNSET'}
                  invalid={!!item.accountId && !accountAllowed(item.accountId, allowedIds)}
                  onAccount={(v) => onUpdate(idx, 'accountId', v)}
                  onPatch={(patch) => onPatch(idx, patch)}
                />
              )}

              {needsAccount && kind === 'landed' && usesLandedTargets(item) && (
                <LandedTargetsField
                  itemId={k}
                  n={n}
                  invoiceDate={invoiceDate}
                  targets={item.landedTargets ?? []}
                  basis={item.landedBasis}
                  excludeIds={ownReceiptLines}
                  shares={landed.targetShares[idx] ?? null}
                  onChange={(patch) => onPatch(idx, patch)}
                />
              )}

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
                {!isService && (
                  <>
                    <Cell label={t('lineEditor.truckWeight')} htmlFor={`pi-truk-${k}`}>
                      <NumberInput
                        step="0.001"
                        id={`pi-truk-${k}`}
                        inputMode="decimal"
                        value={item.timbanganTruk || ''}
                        onChange={(e) => onUpdate(idx, 'timbanganTruk', Number(e.target.value))}
                        placeholder="0"
                        className={numCls}
                      />
                    </Cell>
                    <Cell label={t('lineEditor.refraction')} htmlFor={`pi-ref-${k}`}>
                      <NumberInput
                        step="0.001"
                        id={`pi-ref-${k}`}
                        inputMode="decimal"
                        value={item.refaksi || ''}
                        onChange={(e) => onUpdate(idx, 'refaksi', Number(e.target.value))}
                        // A partial billing bills the physical quantity; refaksi belongs on the closing one (E5-R12).
                        disabled={fromStt && billingModeOf(item) === 'partial' && item.refaksi === 0}
                        placeholder="0"
                        className={numCls}
                      />
                    </Cell>
                  </>
                )}
                <Cell label={isService ? t('lineEditor.quantityRequired') : t('lineEditor.receivedKgRequired')} htmlFor={`pi-qty-${k}`}>
                  <NumberInput
                    step="0.001"
                    id={`pi-qty-${k}`}
                    inputMode="decimal"
                    value={item.timbanganDiterima || ''}
                    onChange={(e) => onUpdate(idx, 'timbanganDiterima', Number(e.target.value))}
                    placeholder={isService ? '1' : '0'}
                    className={cn(numCls, 'font-semibold')}
                  />
                </Cell>
                <Cell label={isService ? t('lineEditor.unitPriceRequired') : t('lineEditor.unitPriceKgRequired')} htmlFor={`pi-rate-${k}`}>
                  <NumberInput
                    step="0.01"
                    id={`pi-rate-${k}`}
                    aria-label={t('lineEditor.unitPriceRow', { n })}
                    inputMode="decimal"
                    value={item.rate || ''}
                    onChange={(e) => onUpdate(idx, 'rate', Number(e.target.value))}
                    placeholder="0"
                    className={numCls}
                  />
                </Cell>
                <Cell label={t('lineEditor.vatPct')} htmlFor={`pi-ppn-${k}`}>
                  <NumberInput
                    step="0.01"
                    id={`pi-ppn-${k}`}
                    inputMode="decimal"
                    value={item.taxPct || ''}
                    onChange={(e) => onUpdate(idx, 'taxPct', clampPct(e.target.value))}
                    disabled={buysAsset && vat.regime === 'UNSET' && !item.taxPct}
                    placeholder="0"
                    className={numCls}
                  />
                </Cell>
                <Cell label={t('lineEditor.pphPct')} htmlFor={`pi-pph-${k}`}>
                  <NumberInput
                    step="0.01"
                    id={`pi-pph-${k}`}
                    inputMode="decimal"
                    value={item.pphPct || ''}
                    onChange={(e) => onUpdate(idx, 'pphPct', clampPct(e.target.value))}
                    disabled={buysAsset && !item.pphPct}
                    placeholder="0"
                    className={numCls}
                  />
                </Cell>
                <Cell label={t('lineEditor.deduction')} htmlFor={`pi-pot-${k}`}>
                  <NumberInput
                    step="0.01"
                    id={`pi-pot-${k}`}
                    inputMode="decimal"
                    value={item.potonganItem || ''}
                    onChange={(e) => onUpdate(idx, 'potonganItem', Math.max(0, Number(e.target.value)))}
                    placeholder="0"
                    className={numCls}
                  />
                </Cell>
              </div>
              {asksTreatment(vat.regime, calc.ppn) && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Cell label={tv('purchase.label')} htmlFor={`pi-vat-${k}`}>
                    <VatTreatmentPicker
                      id={`pi-vat-${k}`}
                      line={n}
                      value={item.vatTreatment}
                      onChange={(v) => onUpdate(idx, 'vatTreatment', v)}
                      sharedPct={vat.sharedPct}
                      deduction={calc.ppn < 0}
                    />
                    {calc.ppn < 0 && <p className="text-xs text-muted-foreground">{tv('purchase.deduction')}</p>}
                  </Cell>
                </div>
              )}
              {item.poTerms && (
                <p className="text-xs text-muted-foreground">
                  {t(item.poTerms.unitPrice == null ? 'lineEditor.vatFromPo' : 'lineEditor.fromPo', { number: item.poTerms.poNumber })}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

interface ReceiptBillingFieldProps {
  item: InvoiceItem;
  n: number;
  onMode: (mode: BillingMode) => void;
}

/** Partial or closing billing of an STT line, with what is left to bill on it (E5-R12). */
function ReceiptBillingField({ item, n, onMode }: ReceiptBillingFieldProps) {
  const { t } = useTranslation('purchasing');
  const mode = billingModeOf(item);
  const issue = receiptBillingIssue(item);
  const remainder = item.receiptRemainder;
  const qty = (v: number) => formatNumber(v, { maxDecimals: 3 });
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:items-center">
      <ChoiceCards<BillingMode>
        label={t('lineEditor.billing.modeRow', { n })}
        value={mode}
        onChange={onMode}
        options={[
          { value: 'final', label: t('lineEditor.billing.final'), hint: t('lineEditor.billing.finalHint') },
          { value: 'partial', label: t('lineEditor.billing.partial'), hint: t('lineEditor.billing.partialHint') },
        ]}
      />
      <div className="space-y-0.5 text-xs" aria-live="polite">
        {remainder != null && (
          <p className="text-muted-foreground">{t('lineEditor.billing.remainder', { qty: qty(remainder), unit: item.unit })}</p>
        )}
        {issue === 'overRemainder' && remainder != null && (
          <p className="font-medium text-danger-text">{t('lineEditor.billing.overRemainder', { qty: qty(remainder), unit: item.unit })}</p>
        )}
        {issue === 'partialRefaksi' && <p className="font-medium text-danger-text">{t('lineEditor.billing.partialRefaksi')}</p>}
        {!issue && partialClosesLine(item) && <p className="text-muted-foreground">{t('lineEditor.billing.partialCloses')}</p>}
      </div>
    </div>
  );
}

interface LineAccountFieldProps {
  item: InvoiceItem;
  n: number;
  landedCost: boolean;
  hasReceipt: boolean;
  accountOptions: PickerOption[] | null;
  /** The picked account is a fixed asset account. */
  buysAsset: boolean;
  /** The company has not answered its VAT status. */
  vatStatusUnset: boolean;
  /** The picked account is not one the server accepts for a line (e.g. Persediaan on an old invoice). */
  invalid: boolean;
  onAccount: (accountId: string) => void;
  onPatch: (patch: Partial<InvoiceItem>) => void;
}

type LandedSpread = 'invoice' | 'targets';

/**
 * Account picker and landed-cost mark of a line without inventory item (E5-R10). A landed-cost line
 * spreads over this invoice's STT lines or over STT lines it picks from any Supplier (E5-R14); without
 * STT lines on the invoice only the picked ones are left.
 */
function LineAccountField({ item, n, landedCost, hasReceipt, accountOptions, buysAsset, vatStatusUnset, invalid, onAccount, onPatch }: LineAccountFieldProps) {
  const { t } = useTranslation('purchasing');
  const k = item.id;
  const hintId = `pi-landed-hint-${k}`;
  const assetError = () => {
    if (!buysAsset) return null;
    if (item.pphPct) return t('lineEditor.assetTaxInvalid');
    return vatStatusUnset && item.taxPct ? t('lineEditor.assetVatStatusUnset') : null;
  };
  const accountError = invalid ? t('lineEditor.accountInvalid') : assetError();
  const spread: LandedSpread = usesLandedTargets(item) ? 'targets' : 'invoice';
  const onLanded = (on: boolean) =>
    onPatch(on
      ? { isLandedCost: true, landedTargets: hasReceipt ? (item.landedTargets ?? null) : (item.landedTargets ?? []) }
      : { isLandedCost: false, landedTargets: null, landedBasis: null });
  const onSpread = (v: LandedSpread) =>
    onPatch(v === 'targets' ? { landedTargets: item.landedTargets ?? [] } : { landedTargets: null, landedBasis: null });
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {landedCost && hasReceipt ? (
        <ChoiceCards<LandedSpread>
          label={t('landedTargets.spreadRow', { n })}
          value={spread}
          onChange={onSpread}
          options={[
            { value: 'invoice', label: t('landedTargets.spreadInvoice'), hint: t('lineEditor.landedSpread') },
            { value: 'targets', label: t('landedTargets.spreadTargets'), hint: t('landedTargets.spreadTargetsHint') },
          ]}
        />
      ) : landedCost ? (
        <p className="self-center text-xs text-muted-foreground">{t('landedTargets.spreadTargetsHint')}</p>
      ) : (
        <Cell label={t('lineEditor.accountRequired')} htmlFor={`pi-acc-${k}`}>
          <OptionPicker
            id={`pi-acc-${k}`}
            aria-label={t('lineEditor.accountRow', { n })}
            aria-invalid={invalid || undefined}
            aria-required
            value={item.accountId}
            onChange={onAccount}
            options={accountOptions ?? []}
            loading={accountOptions === null}
            searchable
            placeholder={t('lineEditor.pickLineAccount')}
          />
          <p className={cn('text-xs', accountError ? 'text-danger-text' : 'text-muted-foreground')}>
            {accountError ?? (buysAsset ? t('lineEditor.assetAccountHint') : t('lineEditor.accountHint'))}
          </p>
        </Cell>
      )}
      <div className="flex flex-col justify-center gap-1">
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground has-disabled:cursor-not-allowed has-disabled:opacity-60 sm:min-h-0">
          <Checkbox aria-describedby={hintId} checked={landedCost} onCheckedChange={(v) => onLanded(v === true)} />
          {t('lineEditor.landedCost')}
        </label>
        <p id={hintId} className="text-xs text-muted-foreground">
          {hasReceipt ? t('lineEditor.landedCostHint') : t('lineEditor.landedCostNeedsReceipt')}
        </p>
      </div>
    </div>
  );
}
