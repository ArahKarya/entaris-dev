/**
 * Registers a fixed asset together with the source of its cost (E8-R4): a new journal, a journal posted
 * before, or the opening balance; or from a Purchase Invoice, which is then the source. The server generates the number, the schedule and the journal, and asks
 * back (409) about closed months or an opening that may be in the ledger already.
 */
import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import api from '@/lib/api';
import { formatRupiah } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { controlBase } from '@/components/ui/styles';
import { DateInput, Field } from '@/components/shared';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { AccountPicker } from './AccountPicker';
import {
  answerPayload, CLOSED_MONTHS_UNDECIDED, EMPTY_SOURCE, OPENING_MAY_DUPLICATE, PURCHASE_INVOICE_SOURCE, REGISTRATION_SOURCES, sourceErrors, sourcePayload,
  type PurchaseInvoiceSource, type SourceErrors, type SourceValue,
} from './acquisition';
import { AcquisitionSourceFields } from './AcquisitionSourceFields';
import { assetCostPayload, assetVatSplit, EMPTY_ASSET_VAT, type AssetVatValue } from './asset-vat';
import { AssetVatFields } from './AssetVatFields';
import { invalidateAssetPostings } from './disposal';
import { usePurchaseVat } from '../purchase/usePurchaseVat';
import { EamAssetPicker } from './EamAssetPicker';
import { firstDepreciationMonth, isLandOrBuildingAccount, usePurchaseMonthFrom } from './purchaseMonth';
import { ServerQuestionBox } from './ServerQuestionBox';
import { useRoleAccounts } from './useRoleAccounts';
import { useServerQuestion } from './useServerQuestion';
import { FIXED_ASSET_ENDPOINT } from './types';

interface FixedAssetFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Registers an asset this invoice bought: it is the source, and its account, date and amount are filled in. */
  purchase?: PurchaseInvoiceSource;
}

interface FormState {
  name: string;
  category: string;
  acquisitionDate: string;
  acquisitionCost: string;
  depreciationMethod: 'straight_line' | 'none';
  usefulLifeMonths: string;
  salvageValue: string;
  assetAccountId: string;
  depreciationAccountId: string;
  accumulatedDepAccountId: string;
  openingAccumulated: string;
  remainingMonths: string;
  description: string;
  gaAssetId: string;
  /** null = not ticked by hand: yes on a land or building account, else saved as not known (null), never as "no". */
  isLandOrBuilding: boolean | null;
}

const EMPTY: FormState = {
  name: '',
  category: '',
  acquisitionDate: '',
  acquisitionCost: '',
  depreciationMethod: 'straight_line',
  usefulLifeMonths: '',
  salvageValue: '0',
  assetAccountId: '',
  depreciationAccountId: '',
  accumulatedDepAccountId: '',
  openingAccumulated: '',
  remainingMonths: '',
  description: '',
  gaAssetId: '',
  isLandOrBuilding: null,
};

const initialForm = (purchase?: PurchaseInvoiceSource): FormState =>
  purchase
    ? { ...EMPTY, name: purchase.itemName, acquisitionDate: purchase.day, acquisitionCost: String(purchase.left), assetAccountId: purchase.assetAccountId }
    : EMPTY;

type Errors = Partial<Record<keyof FormState, string>>;

const numberClass = `${controlBase} h-10 px-3 md:h-9`;
const isWholeMonths = (v: string) => Number(v) >= 1 && Number.isInteger(Number(v));
/** What the schedule still has to charge. */
const leftToDepreciate = (f: FormState, isOpening: boolean) =>
  Number(f.acquisitionCost) - Number(f.salvageValue || 0) - (isOpening ? Number(f.openingAccumulated || 0) : 0);

function validate(t: TFunction<'finance'>, f: FormState, isOpening: boolean): Errors {
  const e: Errors = {};
  if (!f.name.trim()) e.name = t('fixedAssetFormDialog.errors.name');
  if (!f.category.trim()) e.category = t('fixedAssetFormDialog.errors.category');
  if (!f.acquisitionDate) e.acquisitionDate = t('fixedAssetFormDialog.errors.acquisitionDate');
  if (!(Number(f.acquisitionCost) > 0)) e.acquisitionCost = t('fixedAssetFormDialog.errors.acquisitionCost');
  if (!f.assetAccountId) e.assetAccountId = t('fixedAssetFormDialog.errors.assetAccount');
  if (f.depreciationMethod === 'none') return e;

  if (!isWholeMonths(f.usefulLifeMonths)) e.usefulLifeMonths = t('fixedAssetFormDialog.errors.usefulLife');
  if (Number(f.salvageValue || 0) < 0) e.salvageValue = t('fixedAssetFormDialog.errors.salvageValue');
  else if (Number(f.salvageValue || 0) > Number(f.acquisitionCost)) e.salvageValue = t('fixedAssetFormDialog.errors.salvageTooHigh');
  if (!f.depreciationAccountId) e.depreciationAccountId = t('fixedAssetFormDialog.errors.depreciationAccount');
  if (!f.accumulatedDepAccountId) e.accumulatedDepAccountId = t('fixedAssetFormDialog.errors.accumulatedAccount');
  if (!isOpening) return e;

  const left = leftToDepreciate(f, true);
  if (f.openingAccumulated === '' || Number(f.openingAccumulated) < 0) e.openingAccumulated = t('assetAcquisition.errors.openingAccumulated');
  else if (left < 0 && !e.salvageValue) e.openingAccumulated = t('assetAcquisition.errors.openingTooHigh');
  if (left > 0 && !isWholeMonths(f.remainingMonths)) e.remainingMonths = t('assetAcquisition.errors.remainingMonths');
  return e;
}

type CostPayload = { acquisitionCost: number } | ReturnType<typeof assetCostPayload>;

/** Request body without the answers to the server's questions; a field the method or source does not use is left out. */
function registrationBody(f: FormState, isLandOrBuilding: boolean | null, source: SourceValue, cost: CostPayload, purchase?: PurchaseInvoiceSource) {
  const isOpening = source.source === 'OPENING';
  return {
    name: f.name.trim(),
    category: f.category.trim(),
    description: f.description.trim() || undefined,
    acquisitionDate: f.acquisitionDate,
    ...cost,
    depreciationMethod: f.depreciationMethod,
    assetAccountId: f.assetAccountId,
    gaAssetId: f.gaAssetId || null,
    isLandOrBuilding,
    ...(purchase ? { acquisitionSource: PURCHASE_INVOICE_SOURCE, acquisitionPurchaseInvoiceId: purchase.invoiceId } : sourcePayload(source)),
    ...(f.depreciationMethod === 'none'
      ? {}
      : {
          usefulLifeMonths: Number(f.usefulLifeMonths),
          salvageValue: Number(f.salvageValue || 0),
          depreciationAccountId: f.depreciationAccountId,
          accumulatedDepAccountId: f.accumulatedDepAccountId,
          ...(isOpening
            ? { openingAccumulated: Number(f.openingAccumulated), ...(leftToDepreciate(f, true) > 0 ? { remainingMonths: Number(f.remainingMonths) } : {}) }
            : {}),
        }),
  };
}

export function FixedAssetFormDialog({ open, onOpenChange, purchase }: FixedAssetFormDialogProps) {
  const { t } = useTranslation('finance');
  const { t: tTax } = useTranslation('assetTax');
  const qc = useQueryClient();
  const [form, setForm] = useState<FormState>(() => initialForm(purchase));
  const [errors, setErrors] = useState<Errors>({});
  const [vatValue, setVatValue] = useState<AssetVatValue>(EMPTY_ASSET_VAT);
  const [vatError, setVatError] = useState<string>();
  const [source, setSource] = useState<SourceValue>(EMPTY_SOURCE);
  const [sourceIssues, setSourceIssues] = useState<SourceErrors>({});
  const roles = useRoleAccounts(open);

  const isOpening = source.source === 'OPENING';
  const isDepreciated = form.depreciationMethod !== 'none';
  const purchaseMonthFrom = usePurchaseMonthFrom(open);
  const landOrBuilding = form.isLandOrBuilding ?? isLandOrBuildingAccount(roles.accounts.asset.find((a) => a.id === form.assetAccountId)?.accountNumber);
  // Only a new acquisition journal asks for the PPN: elsewhere it is on the Invoice line, in the linked journal or in the past.
  const hasNewJournal = !purchase && source.source === 'NEW_JOURNAL';
  const vat = usePurchaseVat(form.acquisitionDate);
  const price = Number(form.acquisitionCost);
  const split = hasNewJournal ? assetVatSplit(price, vatValue, vat) : null;
  /** The form with the acquisition cost the PPN gives, for the checks and the monthly amount. */
  const costed: FormState = split ? { ...form, acquisitionCost: String(split.cost) } : form;
  const cost = hasNewJournal ? assetCostPayload(price, vatValue, vat) : { acquisitionCost: price };
  const body = registrationBody(form, form.isLandOrBuilding ?? (landOrBuilding || null), source, cost, purchase);
  const question = useServerQuestion(JSON.stringify(body), [CLOSED_MONTHS_UNDECIDED, OPENING_MAY_DUPLICATE]);

  // Reset on every open (adjust state during render, no effect needed).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setForm(initialForm(purchase));
      setErrors({});
      setVatValue(EMPTY_ASSET_VAT);
      setVatError(undefined);
      setSource(EMPTY_SOURCE);
      setSourceIssues({});
      question.reset();
    }
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => (e[key] ? { ...e, [key]: undefined } : e));
  };

  const questions = useSaveQuestions();
  const { key: idempotencyKey } = useIdempotencyKey(open);
  const createMut = useMutation({
    mutationFn: async () =>
      (await api.post(FIXED_ASSET_ENDPOINT, { ...body, ...answerPayload(question.codes, question.answer) }, { idempotencyKey })).data,
    onSuccess: () => {
      toast.success(t('fixedAssetFormDialog.created'));
      invalidateAssetPostings(qc);
      if (purchase) qc.invalidateQueries({ queryKey: ['purchase-invoice-detail', purchase.invoiceId] });
      qc.invalidateQueries({ queryKey: ['ga-assets'] });
      qc.invalidateQueries({ queryKey: ['ga-asset-detail'] });
      onOpenChange(false);
    },
    onError: (err) => question.onError(err, t('fixedAssetFormDialog.createFailed')),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const found = validate(t, costed, isOpening);
    const missingTreatment = hasNewJournal && split === null ? tTax('vat.errors.treatment') : undefined;
    const issues = purchase ? {} : sourceErrors(t, source);
    setErrors(found);
    setSourceIssues(issues);
    setVatError(missingTreatment);
    question.clearError();
    if (Object.keys(found).length === 0 && Object.keys(issues).length === 0 && !missingTreatment) {
      questions.ask(unusualDates([{ label: t('fixedAssetFormDialog.fields.acquisitionDate'), value: form.acquisitionDate, kind: 'past' }]), () => createMut.mutate());
    }
  };

  const months = Number(isOpening ? form.remainingMonths : form.usefulLifeMonths);
  const left = leftToDepreciate(costed, isOpening);
  const monthly = left > 0 && months > 0 && !(hasNewJournal && split === null) ? left / months : null;
  const monthlyHint = monthly !== null ? t('fixedAssetFormDialog.fields.monthlyHint', { amount: formatRupiah(monthly) }) : undefined;
  // An opening asset goes on from its opening day instead.
  const startHint = isDepreciated && !isOpening && form.acquisitionDate && purchaseMonthFrom !== undefined
    ? tTax('start.hint', { month: firstDepreciationMonth(form.acquisitionDate, purchaseMonthFrom) })
    : undefined;
  const accountHint = (list: readonly unknown[]) => (!roles.isLoading && !roles.isError && list.length === 0 ? t('assetAcquisition.roleEmpty') : undefined);
  const accountError = roles.isError ? t('assetAcquisition.errors.accountsFailed') : undefined;

  const costHint = purchase
    ? t('assetAcquisition.invoiceCostHint', { amount: formatRupiah(purchase.left) })
    : hasNewJournal ? tTax('vat.priceHint') : undefined;

  return (
    <Dialog open={open} onOpenChange={(next) => !createMut.isPending && onOpenChange(next)}>
      <DialogContent size="lg" hideClose={createMut.isPending}>
        <form onSubmit={submit} noValidate className="flex min-w-0 flex-col gap-5">
          <DialogHeader>
            <DialogTitle>{t('fixedAssetFormDialog.title')}</DialogTitle>
            <DialogDescription>
              {t('fixedAssetFormDialog.description')}
            </DialogDescription>
          </DialogHeader>

          <fieldset disabled={createMut.isPending} className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t('fixedAssetFormDialog.fields.name')} required error={errors.name}>
              <Input value={form.name} onChange={(e) => set('name', e.target.value)} maxLength={200} />
            </Field>
            <Field label={t('fixedAssetFormDialog.fields.category')} required error={errors.category}>
              <Input
                value={form.category}
                onChange={(e) => set('category', e.target.value)}
                placeholder={t('fixedAssetFormDialog.fields.categoryPlaceholder')}
                maxLength={100}
              />
            </Field>
            <Field label={t('fixedAssetFormDialog.fields.acquisitionDate')} required error={errors.acquisitionDate} hint={startHint}>
              {(control) => (
                <DateInput
                  id={control.id}
                  required
                  value={form.acquisitionDate}
                  onChange={(v) => set('acquisitionDate', v)}
                />
              )}
            </Field>
            <Field
              label={hasNewJournal ? tTax('vat.price') : t('fixedAssetFormDialog.fields.acquisitionCost')}
              required
              error={errors.acquisitionCost}
              hint={costHint}
            >
              <NumberInput
                step="0.01"
                className={numberClass}
                min={0}
                inputMode="decimal"
                value={form.acquisitionCost}
                onChange={(e) => set('acquisitionCost', e.target.value)}
              />
            </Field>
            <AccountPicker
              label={t('fixedAssetFormDialog.fields.assetAccount')}
              required
              value={form.assetAccountId}
              onChange={(v) => set('assetAccountId', v)}
              accounts={roles.accounts.asset}
              loading={roles.isLoading}
              hint={accountHint(roles.accounts.asset)}
              error={accountError ?? errors.assetAccountId}
            />
            <Field
              label={t('assetAcquisition.method')}
              hint={isDepreciated ? undefined : t('assetAcquisition.methodNoneHint')}
            >
              {(control) => (
                <Select value={form.depreciationMethod} onValueChange={(v) => set('depreciationMethod', v === 'none' ? 'none' : 'straight_line')}>
                  <SelectTrigger {...control}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="straight_line">{t('fixedAssetDetailSheet.straightLine')}</SelectItem>
                    <SelectItem value="none">{t('fixedAssetDetailSheet.noDepreciation')}</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </Field>
            {isDepreciated && (
              <>
                <Field label={t('fixedAssetFormDialog.fields.usefulLife')} required error={errors.usefulLifeMonths}>
                  <NumberInput
                    className={numberClass}
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={form.usefulLifeMonths}
                    onChange={(e) => set('usefulLifeMonths', e.target.value)}
                  />
                </Field>
                <Field
                  label={t('fixedAssetFormDialog.fields.salvageValue')}
                  error={errors.salvageValue}
                  hint={isOpening ? undefined : monthlyHint}
                >
                  <NumberInput
                    step="0.01"
                    className={numberClass}
                    min={0}
                    inputMode="decimal"
                    value={form.salvageValue}
                    onChange={(e) => set('salvageValue', e.target.value)}
                  />
                </Field>
                <AccountPicker
                  label={t('fixedAssetFormDialog.fields.depreciationAccount')}
                  required
                  value={form.depreciationAccountId}
                  onChange={(v) => set('depreciationAccountId', v)}
                  accounts={roles.accounts.expense}
                  loading={roles.isLoading}
                  hint={accountHint(roles.accounts.expense)}
                  error={accountError ?? errors.depreciationAccountId}
                />
                <AccountPicker
                  label={t('fixedAssetFormDialog.fields.accumulatedAccount')}
                  required
                  value={form.accumulatedDepAccountId}
                  onChange={(v) => set('accumulatedDepAccountId', v)}
                  accounts={roles.accounts.accumulated}
                  loading={roles.isLoading}
                  hint={accountHint(roles.accounts.accumulated)}
                  error={accountError ?? errors.accumulatedDepAccountId}
                />
              </>
            )}
            {purchase ? (
              <Field label={t('assetAcquisition.purchaseInvoice')} hint={t(`assetAcquisition.hints.${PURCHASE_INVOICE_SOURCE}`)}>
                <Input value={purchase.invoiceNumber} readOnly />
              </Field>
            ) : (
              <AcquisitionSourceFields
                sources={REGISTRATION_SOURCES}
                value={source}
                onChange={(next) => {
                  setSource(next);
                  setSourceIssues({});
                }}
                errors={sourceIssues}
                assetAccountId={form.assetAccountId || undefined}
              />
            )}
            {hasNewJournal && (
              <AssetVatFields
                price={price}
                value={vatValue}
                onChange={(next) => {
                  setVatValue(next);
                  setVatError(undefined);
                }}
                vat={vat}
                error={vatError}
              />
            )}
            {isOpening && isDepreciated && (
              <>
                <Field
                  label={t('assetAcquisition.openingAccumulated')}
                  required
                  error={errors.openingAccumulated}
                  hint={t('assetAcquisition.openingAccumulatedHint')}
                >
                  <NumberInput
                    step="0.01"
                    className={numberClass}
                    min={0}
                    inputMode="decimal"
                    value={form.openingAccumulated}
                    onChange={(e) => set('openingAccumulated', e.target.value)}
                  />
                </Field>
                <Field
                  label={t('assetAcquisition.remainingMonths')}
                  required={left > 0}
                  error={errors.remainingMonths}
                  hint={monthlyHint ?? t('assetAcquisition.remainingMonthsHint')}
                >
                  <NumberInput
                    className={numberClass}
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={form.remainingMonths}
                    onChange={(e) => set('remainingMonths', e.target.value)}
                  />
                </Field>
              </>
            )}
            <label className="flex cursor-pointer items-start gap-2 text-sm text-foreground sm:col-span-2">
              <Checkbox className="mt-0.5" checked={landOrBuilding} onCheckedChange={(checked) => set('isLandOrBuilding', checked === true)} />
              <span>
                {tTax('landOrBuilding.label')}
                <span className="block text-xs text-muted-foreground">{tTax('landOrBuilding.hint')}</span>
              </span>
            </label>
            <Field label={t('fixedAssetFormDialog.fields.description')} className="sm:col-span-2">
              <Input value={form.description} onChange={(e) => set('description', e.target.value)} maxLength={500} />
            </Field>
            <div className="sm:col-span-2">
              <EamAssetPicker value={form.gaAssetId} onChange={(v) => set('gaAssetId', v)} enabled={open} />
            </div>
          </fieldset>

          <ServerQuestionBox question={question} />

          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={createMut.isPending}>
                {t('fixedAssetFormDialog.cancel')}
              </Button>
            </DialogClose>
            <Button type="submit" loading={createMut.isPending} disabled={!question.answered}>
              {t('fixedAssetFormDialog.save')}
            </Button>
          </DialogFooter>
        </form>
        {questions.dialog}
      </DialogContent>
    </Dialog>
  );
}
