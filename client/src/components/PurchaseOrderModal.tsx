import React, { useDeferredValue, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ClipboardList, Save, Send } from 'lucide-react';
import { toast } from 'sonner';
import { Trans, useTranslation } from 'react-i18next';
import api from '../lib/api';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { OptionPicker, type PickerOption as SelectOption } from './purchase-cash/OptionPicker';
import { FormDialog } from './purchase-cash/FormDialog';
import { Callout, ErrorAlert } from './purchase-cash/ErrorAlert';
import { DateInput, Field, withValidDates } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { DialogClose } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { NumberInput } from '@/components/ui/number-input';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { formatRupiah, LOCALE } from '@/lib/format';
import { computePoTotals, PAYMENT_TERM_PRESETS, poDueDate } from '@/lib/purchaseOrderCalc';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { todayLocal } from '@/lib/date';
import { isBefore, unusualDates } from '@/lib/unusual-dates';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { PoLinesEditor, type POItem, type PoItemOption } from './purchase/PoLinesEditor';
import { firstWithoutTreatment, itemVatPct, treatmentPayload, vatTotals, type VatTreatment } from './purchase/purchase-vat';
import { PurchaseVatTotals } from './purchase/PurchaseVatTotals';
import { useChosenTreatment, usePurchaseVat } from './purchase/usePurchaseVat';
import { cn } from '@/lib/utils';
import { fetchItemsOf } from '@/lib/inventoryItemLists';

const defaultItem = (): POItem => ({
  id: crypto.randomUUID(),
  inventoryItemId: '',
  itemName: '',
  quantity: 0,
  unit: 'Kg',
  estimatedRate: 0,
  discount: 0,
  taxPct: 0,
  vatTreatment: null,
  description: '',
});

type Num = number | string;

interface StockItemRow { id: string; code: string; name: string; unit: string; isActive?: boolean; vatStatus?: string | null }

/** Existing PO (GET /purchase-orders/:id) used to prefill edit / duplicate. */
export interface PurchaseOrderSource {
  id: string;
  poNumber: string;
  date: string;
  status?: string;
  approvalStatus?: string | null;
  partyId: string | null;
  /** Included by GET /purchase-orders/:id; keeps the picker filled when the supplier is outside the loaded list. */
  supplier?: { id: string; name: string } | null;
  expectedDeliveryDate: string | null;
  notes: string | null;
  terms: string | null;
  paymentTermDays?: number | null;
  warehouseId?: string | null;
  supplierQuoteRef?: string | null;
  otherCosts?: Num;
  otherCostsLabel?: string | null;
  items: Array<{
    inventoryItemId: string | null;
    itemName: string;
    quantity: Num;
    unit: string;
    estimatedRate: Num;
    discount?: Num;
    taxPct?: Num;
    vatTreatment?: VatTreatment | null;
    description: string | null;
  }>;
}

export type PurchaseOrderModalMode = 'create' | 'edit' | 'duplicate';

interface Props {
  onClose: () => void;
  /** edit → PUT the source PO; duplicate → new PO prefilled from source, dated today. */
  mode?: PurchaseOrderModalMode;
  source?: PurchaseOrderSource | null;
}

const dayPart = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '');

type ChosenOn = ReturnType<typeof useChosenTreatment>;

const toFormItems = (source: PurchaseOrderSource | null, chosenOn: ChosenOn): POItem[] =>
  source && source.items.length > 0
    ? source.items.map((it) => ({
        id: crypto.randomUUID(),
        inventoryItemId: it.inventoryItemId ?? '',
        itemName: it.itemName,
        quantity: Number(it.quantity) || 0,
        unit: it.unit,
        estimatedRate: Number(it.estimatedRate) || 0,
        discount: Number(it.discount ?? 0) || 0,
        taxPct: Number(it.taxPct ?? 0) || 0,
        vatTreatment: chosenOn(dayPart(source.date), it.vatTreatment),
        description: it.description ?? '',
      }))
    : [defaultItem()];

const termChoice = (days: number | null | undefined): string => {
  if (days == null) return '';
  return (PAYMENT_TERM_PRESETS as readonly number[]).includes(days) ? String(days) : 'custom';
};

/** Validation messages are stored as translated text at validation time. */
type Errors = Partial<Record<'date' | 'expectedDelivery' | 'partyId' | 'items' | 'term' | 'otherCosts', string>> & {
  lines?: Record<string, string>;
};

type SaveIntent = 'draft' | 'submit';

interface WarehouseOption { id: string; code: string; name: string; isActive: boolean }
/** POST /purchase-orders and /:id/submit response (subset). */
interface SavedPo { poNumber: string; approvalRequestId?: string | null }

const PurchaseOrderModal: React.FC<Props> = ({ onClose, mode = 'create', source = null }) => {
  const { t } = useTranslation('purchasing');
  const { t: tv } = useTranslation('vat');
  const { key: idempotencyKey } = useIdempotencyKey();
  const queryClient = useQueryClient();
  const today = todayLocal();
  const isEdit = mode === 'edit' && !!source;
  // Draft (edit or new) offers "Simpan Draf" + "Ajukan"; an ordered PO only "Simpan Perubahan".
  const isDraftFlow = !isEdit || source?.status === 'Draft';

  const [date, setDate] = useState(() => (isEdit ? dayPart(source?.date) : today));
  const [partyId, setPartyId] = useState(source?.partyId ?? '');
  const [expectedDeliveryDate, setExpectedDeliveryDate] = useState(() =>
    isEdit ? dayPart(source?.expectedDeliveryDate) : '',
  );
  const vat = usePurchaseVat(date);
  const chosenOn = useChosenTreatment();
  const [notes, setNotes] = useState(source?.notes ?? '');
  const [terms, setTerms] = useState(source?.terms ?? '');
  const [warehouseId, setWarehouseId] = useState(source?.warehouseId ?? '');
  const [supplierQuoteRef, setSupplierQuoteRef] = useState(source?.supplierQuoteRef ?? '');
  const [termSel, setTermSel] = useState(() => termChoice(source?.paymentTermDays));
  const [customTerm, setCustomTerm] = useState(() =>
    termChoice(source?.paymentTermDays) === 'custom' ? String(source?.paymentTermDays) : '',
  );
  const [otherCosts, setOtherCosts] = useState(() => Number(source?.otherCosts ?? 0) || 0);
  const [otherCostsLabel, setOtherCostsLabel] = useState(source?.otherCostsLabel ?? '');
  const [items, setItems] = useState<POItem[]>(() => toFormItems(source, chosenOn));
  /** Set by the first save: from then on the fields are checked while they are corrected. */
  const [checked, setChecked] = useState<SaveIntent | null>(null);
  const questions = useSaveQuestions();
  const [serverError, setServerError] = useState('');
  const [isUmum, setIsUmum] = useState(() => !!source && !source.partyId);

  const { data: inventoryItems } = useQuery({
    queryKey: ['inventory-items-po'],
    queryFn: () => fetchItemsOf<StockItemRow>('own'),
  });

  const { data: warehouses } = useQuery({
    queryKey: ['warehouses-active'],
    queryFn: async () => {
      const res = await api.get('/warehouses');
      const all: WarehouseOption[] = res.data.data ?? res.data;
      return all.filter((w) => w.isActive);
    },
  });

  const partyPicker = usePartyPicker({ type: 'Supplier', selectedId: partyId || null, known: source?.supplier });
  const warehouseOptions: SelectOption[] = (warehouses ?? []).map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` }));
  const itemOptions: PoItemOption[] = (inventoryItems ?? []).map((i) => ({
    value: i.id,
    label: `${i.code} · ${i.name}`,
    isActive: i.isActive !== false,
    meta: { unit: i.unit, name: i.name, vatStatus: i.vatStatus },
  }));

  const onItemPick = (idx: number, invId: string) => {
    const meta = itemOptions.find((o) => o.value === invId)?.meta;
    setItems((prev) =>
      prev.map((it, i) =>
        i === idx
          ? {
              ...it,
              inventoryItemId: invId,
              itemName: meta?.name ?? it.itemName,
              unit: meta?.unit ?? it.unit,
              taxPct: itemVatPct(meta?.vatStatus, vat) ?? it.taxPct,
            }
          : it,
      ),
    );
  };

  const updateItem = (idx: number, patch: Partial<POItem>) => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  };
  const addItem = () => setItems((prev) => [...prev, defaultItem()]);
  const removeItem = (idx: number) => setItems((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));

  const totals = computePoTotals(items, otherCosts);
  const vatLines = items.map((it, i) => ({ ppn: totals.lines[i]?.taxAmount ?? 0, vatTreatment: it.vatTreatment }));
  const vatSplit = vatTotals(vatLines, vat);
  const paymentTermDays = termSel === '' ? null : termSel === 'custom' ? (customTerm === '' ? NaN : Number(customTerm)) : Number(termSel);
  const dueDate = Number.isFinite(paymentTermDays) ? poDueDate(date, paymentTermDays) : null;

  // Live hint: will "Ajukan" go through approval? (rule PurchaseOrder, grandTotal ≥ minAmount)
  const deferredTotal = useDeferredValue(Math.round(totals.grandTotal));
  const { data: approvalCheck } = useQuery({
    queryKey: ['approval-check', 'PurchaseOrder', deferredTotal],
    queryFn: async () => (await api.get('/approvals/check', { params: { documentType: 'PurchaseOrder', amount: deferredTotal } })).data as { required: boolean },
    staleTime: 30_000,
  });
  const needsApproval = !!approvalCheck?.required;
  // Ordered PO: raising the total into an approval rule's range is refused by the server.
  const [originalGrandTotal] = useState(() =>
    source ? computePoTotals(toFormItems(source, chosenOn), Number(source.otherCosts ?? 0) || 0).grandTotal : 0,
  );
  const increaseBlocked = !isDraftFlow && needsApproval && totals.grandTotal > originalGrandTotal;

  const afterSave = (msg: string) => {
    queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
    if (source?.id) queryClient.invalidateQueries({ queryKey: ['purchase-order-detail', source.id] });
    queryClient.invalidateQueries({ queryKey: ['approval-requests'] });
    toast.success(msg);
    onClose();
  };

  const mutation = useMutation({
    mutationFn: async ({ data, intent }: { data: Record<string, unknown>; intent: SaveIntent }): Promise<SavedPo | null> => {
      if (!isEdit) return (await api.post<SavedPo>('/purchase-orders', { ...data, saveAs: intent }, { idempotencyKey })).data;
      await api.put(`/purchase-orders/${source!.id}`, data);
      if (isDraftFlow && intent === 'submit') return (await api.post<SavedPo>(`/purchase-orders/${source!.id}/submit`)).data;
      return null;
    },
    onSuccess: (po: SavedPo | null, { intent }) => {
      const number = po?.poNumber ?? source?.poNumber ?? '';
      if (intent === 'draft' || !isDraftFlow) {
        afterSave(isEdit ? t('poForm.toastSaved', { number }) : t('poForm.toastDraftSaved', { number }));
      } else if (po?.approvalRequestId) {
        afterSave(t('poForm.toastSubmittedApproval', { number }));
      } else {
        afterSave(t('poForm.toastOrdered', { number }));
      }
    },
    onError: (err: { response?: { data?: { error?: string } } }) =>
      setServerError(err.response?.data?.error || t('poForm.errorSave')),
  });

  const validate = (intent: SaveIntent): Errors => {
    const e: Errors = {};
    if (!date) e.date = t('poForm.errors.date');
    if (isBefore(expectedDeliveryDate, date)) e.expectedDelivery = t('poForm.errors.deliveryBeforeDate');
    if (!isUmum && !partyId) e.partyId = t('poForm.errors.supplier');
    if (termSel === 'custom' && !(paymentTermDays != null && Number.isInteger(paymentTermDays) && paymentTermDays >= 0 && paymentTermDays <= 365)) {
      e.term = t('poForm.errors.term');
    }
    if (!(otherCosts >= 0)) e.otherCosts = t('poForm.errors.otherCosts');
    const lines: Record<string, string> = {};
    items.forEach((it, index) => {
      const filled = it.itemName || it.quantity || it.estimatedRate;
      if (!filled) return;
      if (!it.itemName.trim()) lines[it.id] = t('poForm.errors.itemName');
      else if (!(it.quantity > 0)) lines[it.id] = t('poForm.errors.qty');
      else if (it.estimatedRate < 0) lines[it.id] = t('poForm.errors.price');
      else if (it.discount < 0 || it.discount > 100) lines[it.id] = t('poForm.errors.discount');
      else if (it.taxPct < 0 || it.taxPct > 100) lines[it.id] = t('poForm.errors.vat');
      // A draft may wait for the choice; the server asks for it when the PO is submitted.
      else if (intent === 'submit' && firstWithoutTreatment(vat.regime, [vatLines[index]!]) === 0) lines[it.id] = tv('purchase.missing', { n: index + 1 });
    });
    if (Object.keys(lines).length > 0) e.lines = lines;
    if (!items.some((it) => it.itemName.trim() && it.quantity > 0)) e.items = t('poForm.errors.items');
    return e;
  };

  const handleSave = (intent: SaveIntent) => {
    setServerError('');
    setChecked(intent);
    if (Object.keys(validate(intent)).length > 0) return;
    const dates = unusualDates([
      { label: t('poForm.date'), value: date, kind: 'event' },
      { label: t('poForm.expectedDelivery'), value: expectedDeliveryDate, kind: 'due', from: date },
    ]);
    questions.ask(dates, () => save(intent));
  };

  const save = (intent: SaveIntent) => {
    const validItems = items.flatMap((it, i) => (it.itemName.trim() && it.quantity > 0 ? [{ ...it, vatTreatment: treatmentPayload(vat.regime, vatLines[i]!) }] : []));
    mutation.mutate({
      intent,
      data: {
        date,
        partyId: isUmum ? null : partyId,
        expectedDeliveryDate: expectedDeliveryDate || null,
        notes: notes.trim() || null,
        terms: terms.trim() || null,
        paymentTermDays: Number.isFinite(paymentTermDays) ? paymentTermDays : null,
        warehouseId: warehouseId || null,
        supplierQuoteRef: supplierQuoteRef.trim() || null,
        otherCosts: otherCosts || 0,
        otherCostsLabel: otherCostsLabel.trim() || null,
        items: validItems.map((it) => ({
          inventoryItemId: it.inventoryItemId || null,
          itemName: it.itemName.trim(),
          quantity: Number(it.quantity),
          unit: it.unit,
          estimatedRate: Number(it.estimatedRate) || 0,
          discount: Number(it.discount) || 0,
          taxPct: Number(it.taxPct) || 0,
          vatTreatment: it.vatTreatment,
          description: it.description.trim() || null,
        })),
      },
    });
  };

  const errors: Errors = checked ? validate(checked) : {};
  const pendingIntent = mutation.isPending ? mutation.variables?.intent : null;
  const submitLabel = needsApproval ? t('poForm.saveAndSubmit') : t('poForm.saveAndOrder');
  const termLabel = (days: number) => (days === 0 ? t('poTerm.cash') : t('poTerm.days', { count: days }));

  const title = isEdit
    ? t('poForm.titleEdit', { number: source!.poNumber })
    : mode === 'duplicate' && source
      ? t('poForm.titleDuplicate', { number: source.poNumber })
      : t('poForm.titleCreate');

  const footer = (
    <>
      <DialogClose asChild>
        <Button type="button" variant="outline" className="h-11 sm:h-9" disabled={mutation.isPending}>
          {t('shared.cancel')}
        </Button>
      </DialogClose>
      {isDraftFlow ? (
        <>
          <Button
            type="button"
            variant="secondary"
            data-saves
            className="h-11 sm:h-9"
            onClick={withValidDates(() => handleSave('draft'))}
            disabled={mutation.isPending}
            loading={pendingIntent === 'draft'}
          >
            {pendingIntent !== 'draft' && <Save aria-hidden />}
            {t('poForm.saveDraft')}
          </Button>
          <Button
            type="button"
            className="h-11 sm:h-9"
            onClick={withValidDates(() => handleSave('submit'))}
            disabled={mutation.isPending}
            loading={pendingIntent === 'submit'}
          >
            {pendingIntent !== 'submit' && <Send aria-hidden />}
            {submitLabel}
          </Button>
        </>
      ) : (
        <Button
          type="button"
          className="h-11 sm:h-9"
          onClick={withValidDates(() => handleSave('submit'))}
          disabled={mutation.isPending}
          loading={mutation.isPending}
        >
          {!mutation.isPending && <ClipboardList aria-hidden />}
          {mutation.isPending ? t('shared.saving') : t('poForm.saveChanges')}
        </Button>
      )}
    </>
  );

  return (
    <FormDialog
      open
      onClose={onClose}
      size="doc"
      className="lg:max-w-6xl"
      title={title}
      description={t('poForm.description')}
      busy={mutation.isPending}
      footer={footer}
    >
      {isEdit && source?.approvalStatus === 'Rejected' && (
        <Callout tone="warning">{t('poForm.rejectedNotice')}</Callout>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Field label={t('poForm.date')} required error={errors.date}>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label={t('poForm.expectedDelivery')} error={errors.expectedDelivery}>
          <DateInput value={expectedDeliveryDate} onChange={setExpectedDeliveryDate} />
        </Field>
        <div className="flex items-end">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground sm:min-h-9">
            <Checkbox
              checked={isUmum}
              onCheckedChange={(v) => {
                const checked = v === true;
                setIsUmum(checked);
                if (checked) setPartyId('');
              }}
            />
            {t('poForm.generalPO')}
          </label>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {!isUmum && (
          <Field label={t('poForm.supplier')} required error={errors.partyId}>
            <OptionPicker {...partyPicker.pickerProps} value={partyId} onChange={setPartyId} placeholder={t('poForm.supplierPlaceholder')} />
          </Field>
        )}
        <Field label={t('poForm.warehouse')} hint={t('poForm.warehouseHint')}>
          <OptionPicker options={warehouseOptions} value={warehouseId} onChange={setWarehouseId} placeholder={t('poForm.warehousePlaceholder')} />
        </Field>
        <Field label={t('poForm.supplierQuoteRef')}>
          <Input type="text" value={supplierQuoteRef} onChange={(e) => setSupplierQuoteRef(e.target.value)} maxLength={100} placeholder={t('poForm.supplierQuoteRefPlaceholder')} />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Field
          label={t('poForm.paymentTerm')}
          error={errors.term}
          hint={
            dueDate
              ? t('poForm.dueDateHint', {
                  date: new Date(`${dueDate}T00:00:00`).toLocaleDateString(LOCALE, { day: '2-digit', month: 'short', year: 'numeric' }),
                })
              : undefined
          }
        >
          {(c) => (
            <div className={cn('grid gap-2', termSel === 'custom' && 'grid-cols-[minmax(0,1fr)_6rem]')}>
              <OptionPicker
                id={c.id}
                aria-describedby={c['aria-describedby']}
                aria-invalid={c['aria-invalid']}
                value={termSel}
                onChange={setTermSel}
                searchable={false}
                placeholder={t('poForm.termNone')}
                emptyLabel={t('poForm.termNone')}
                options={[
                  ...PAYMENT_TERM_PRESETS.map((d) => ({ value: String(d), label: termLabel(d) })),
                  { value: 'custom', label: t('poForm.termOther') },
                ]}
              />
              {termSel === 'custom' && (
                <NumberInput aria-label={t('poForm.termDaysAria')} min={0} max={365} step={1} value={customTerm} onChange={(e) => setCustomTerm(e.target.value)} placeholder={t('poForm.termDaysPlaceholder')} className="h-10 text-right md:h-9" />
              )}
            </div>
          )}
        </Field>
        <Field label={t('poForm.notes')} className="sm:col-span-2">
          <Input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>

      <Field label={t('poForm.terms')}>
        <Textarea value={terms} onChange={(e) => setTerms(e.target.value)} rows={2} placeholder={t('poForm.termsPlaceholder')} />
      </Field>

      <PoLinesEditor
        items={items}
        amounts={totals.lines}
        vat={vat}
        itemOptions={itemOptions}
        stockItems={inventoryItems}
        lineErrors={errors.lines}
        error={errors.items}
        onUpdate={updateItem}
        onPickItem={onItemPick}
        onAdd={addItem}
        onRemove={removeItem}
      />

      <div className="flex flex-col sm:flex-row sm:justify-end">
        <div className="w-full space-y-1.5 text-sm sm:w-96" role="group" aria-label={t('poForm.summary')}>
          <dl className="space-y-1.5">
            <div className="flex justify-between"><dt className="text-muted-foreground">{t('poForm.subtotal')}</dt><dd className="num" data-testid="po-subtotal">{formatRupiah(totals.subtotal)}</dd></div>
            <div className="flex justify-between"><dt className="text-muted-foreground">{t('poForm.discount')}</dt><dd className="num">− {formatRupiah(totals.discountTotal)}</dd></div>
            <div className="flex justify-between"><dt className="text-muted-foreground">{t('poForm.vat')}</dt><dd className="num">{formatRupiah(totals.taxTotal)}</dd></div>
            {vat.regime === 'PKP' && totals.taxTotal > 0 && vatSplit && <PurchaseVatTotals totals={vatSplit} />}
          </dl>
          {vat.regime === 'NON_PKP' && <p className="text-xs text-muted-foreground">{tv('purchase.nonPkp')}</p>}
          {vat.regime === 'PKP' && isDraftFlow && !vatSplit && <p className="text-xs text-muted-foreground">{tv('purchase.draftHint')}</p>}
          <div className="flex items-start gap-2 pt-1">
            <Field label={t('poForm.otherCostsLabel')} hideLabel className="flex-1">
              <Input type="text" value={otherCostsLabel} onChange={(e) => setOtherCostsLabel(e.target.value)} maxLength={100} placeholder={t('poForm.otherCostsLabelPlaceholder')} className="text-xs" />
            </Field>
            <Field label={t('poForm.otherCostsAmount')} hideLabel error={errors.otherCosts} className="w-36">
              <NumberInput step="0.01" min={0} value={otherCosts || ''} onChange={(e) => setOtherCosts(Number(e.target.value))} placeholder="0" className="num h-10 text-right md:h-9" />
            </Field>
          </div>
          <dl className="border-t border-border pt-2 text-base font-semibold">
            <div className="flex justify-between">
              <dt>{t('poForm.grandTotal')}</dt><dd className="num" data-testid="po-grand-total">{formatRupiah(totals.grandTotal)}</dd>
            </div>
          </dl>
        </div>
      </div>

      <ErrorAlert message={serverError} />

      {increaseBlocked && (
        <Callout tone="warning" className="text-xs">
          {t('poForm.increaseBlocked', { amount: formatRupiah(originalGrandTotal) })}
        </Callout>
      )}

      {isDraftFlow && needsApproval && (
        <Callout tone="warning" className="text-xs">
          <Trans t={t} i18nKey="poForm.needsApprovalNotice" components={{ b: <b /> }} />
        </Callout>
      )}
      {questions.dialog}
    </FormDialog>
  );
};

export default PurchaseOrderModal;
