import React, { useState, useMemo, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { toast } from 'sonner';
import { Trans, useTranslation } from 'react-i18next';
import { Plus, X, Paperclip, FileText, Image as ImageIcon } from 'lucide-react';
import { formatRupiah, formatNumber } from '@/lib/format';
import { todayLocal } from '@/lib/date';
import { isBefore, shiftDate, unusualDates } from '@/lib/unusual-dates';
import { pickAttachments } from '@/lib/attachments';
import { NumberInput } from '@/components/ui/number-input';
import { Button } from '@/components/ui/button';
import { DialogClose } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { Field, DateInput, withValidDates } from '@/components/shared';
import { FormDialog } from './purchase-cash/FormDialog';
import { OptionPicker } from './purchase-cash/OptionPicker';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { Callout, ErrorAlert } from './purchase-cash/ErrorAlert';
import { InvoiceLineEditor } from './purchase/InvoiceLineEditor';
import { defaultItem, computeLine, type InvoiceItem } from './purchase/invoice-item';
import { ThreeWayMatchPanel } from './purchase/ThreeWayMatchPanel';
import { PurchaseVatTotals } from './purchase/PurchaseVatTotals';
import { firstWithoutTreatment, itemVatPct, treatmentPayload, vatTotals } from './purchase/purchase-vat';
import { useChosenTreatment, usePurchaseVat } from './purchase/usePurchaseVat';
import { useMatchPreview } from './purchase/useMatchPreview';
import { MATCH_OVERRIDE_REASON_MIN, softVarianceCount, withoutUnpriced } from './purchase/three-way-match';
import { incompleteLineHint, matchQuestions, waitingQuestions } from './purchase/invoice-form-hints';
import { PendingReceiptPicker } from './purchase/PendingReceiptPicker';
import { cap } from '@/lib/permissions';
import { accountAllowed, linePayloadAccount, linesMissingAccount, planLandedCost } from './purchase/invoice-line-accounts';
import {
  billingModePayload,
  invoiceTermDays,
  receiptBillingIssue,
  receiptLinesToItems,
  withBillingMode,
  type PendingReceipt,
} from './purchase/receipt-billing';
import { useAccountRuleOptions } from './purchase/useAccountRuleOptions';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';

const MAX_ATTACHMENTS = 5;
/** Days until the invoice is due when no PO says otherwise. */
const DEFAULT_TERM_DAYS = 30;

interface PurchaseInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** When provided, modal opens with these values prefilled (re-create after cancel). */
  prefill?: {
    date?: string;
    dueDate?: string;
    partyId?: string;
    notes?: string;
    biayaLain?: number;
    biayaLainAccountId?: string;
    items?: InvoiceItem[];
  } | null;
  /** Resubmit mode: submit ke endpoint resubmit alih-alih create. */
  resubmitRequestId?: string | null;
  /** The posted invoice has a fixed asset line, whose asset is still to be registered. */
  onAssetsBought?: (invoiceId: string) => void;
}

const PurchaseInvoiceModal: React.FC<PurchaseInvoiceModalProps> = ({ isOpen, onClose, prefill, resubmitRequestId, onAssetsBought }) => {
  const { t } = useTranslation('purchasing');
  const { t: tv } = useTranslation('vat');
  const [invoiceDate, setInvoiceDate] = useState(() => prefill?.date ?? todayLocal());
  // null = follows the invoice date by the payment term; set once the user picks a date.
  const [manualDueDate, setManualDueDate] = useState<string | null>(prefill?.dueDate ?? null);
  const [partyId, setPartyId] = useState(prefill?.partyId ?? '');
  const [notes, setNotes] = useState(prefill?.notes ?? '');
  const [biayaLain, setBiayaLain] = useState(prefill?.biayaLain ?? 0);
  const [biayaLainAccountId, setBiayaLainAccountId] = useState(prefill?.biayaLainAccountId ?? '');
  const chosenOn = useChosenTreatment();
  // A treatment the server stored by itself on a day that was not PKP is no choice: the form asks again.
  const prefillItems = (): InvoiceItem[] | null => {
    if (!prefill?.items?.length) return null;
    const day = prefill.date ?? todayLocal();
    return prefill.items.map((i) => ({ ...i, vatTreatment: chosenOn(day, i.vatTreatment) }));
  };
  const [items, setItems] = useState<InvoiceItem[]>(() => prefillItems() ?? [defaultItem()]);

  // Reset state when prefill changes (e.g. user edits a different invoice)
  React.useEffect(() => {
    if (isOpen && prefill) {
      setInvoiceDate(prefill.date ?? todayLocal());
      setManualDueDate(prefill.dueDate ?? null);
      setPartyId(prefill.partyId ?? '');
      setNotes(prefill.notes ?? '');
      setBiayaLain(prefill.biayaLain ?? 0);
      setBiayaLainAccountId(prefill.biayaLainAccountId ?? '');
      const filled = prefillItems();
      if (filled) setItems(filled);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- settings loaded later must not undo what was typed
  }, [isOpen, prefill]);
  const vat = usePurchaseVat(invoiceDate);
  const dueDate = manualDueDate ?? shiftDate(invoiceDate, { days: invoiceTermDays(items, DEFAULT_TERM_DAYS) });
  const dueBeforeDate = isBefore(dueDate, invoiceDate);
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [matchOverrideReason, setMatchOverrideReason] = useState('');

  const queryClient = useQueryClient();

  const partyPicker = usePartyPicker({ type: 'Supplier', selectedId: partyId || null });

  const { data: inventoryItems } = useQuery({
    queryKey: ['inventory-items-active'],
    queryFn: async () => {
      const res = await api.get('/inventory/items');
      const all: any[] = res.data.data ?? res.data;
      return all.filter((i: any) => i.isActive !== false);
    },
  });

  // Accounts a line without item, and biayaLain without STT, may take: the server's PURCHASE_LINE_RULE
  // (E5-R10). A line may also buy a fixed asset (PURCHASE_ASSET_LINE_RULE, E8-R4), biayaLain may not.
  const accountOptions = useAccountRuleOptions('purchase_line', isOpen);
  const assetOptions = useAccountRuleOptions('purchase_asset_line', isOpen);
  const lineOptions = useMemo(() => (accountOptions && assetOptions ? [...accountOptions, ...assetOptions] : null), [accountOptions, assetOptions]);
  const allowedAccountIds = useMemo(() => (accountOptions ? new Set(accountOptions.map((o) => o.value)) : null), [accountOptions]);
  const lineAccountIds = useMemo(() => (lineOptions ? new Set(lineOptions.map((o) => o.value)) : null), [lineOptions]);
  const assetAccountIds = useMemo(() => new Set(assetOptions?.map((o) => o.value)), [assetOptions]);

  // Pending STTs (submitted, something left to bill, non-legacy) of the chosen supplier, each line
  // with its remainder (E5-R12). Used by the "Dari STT/BPB" toggle to prefill items.
  const { data: pendingSTTs } = useQuery({
    queryKey: ['stt-pending', partyId],
    queryFn: async (): Promise<PendingReceipt[]> => {
      if (!partyId) return [];
      const res = await api.get(`/goods-receipts/pending?partyId=${partyId}`);
      return res.data.data ?? res.data ?? [];
    },
    enabled: !!partyId,
  });

  const [fromSTTMode, setFromSTTMode] = useState(false);
  // Multi-pilih: 1 invoice bisa digabung dari beberapa STT sekaligus
  // (mis. beberapa rit dari supplier yang sama pada tanggal berdekatan).
  const [selectedSTTIds, setSelectedSTTIds] = useState<Set<string>>(new Set());

  // Toggle satu STT: tambah/hapus baris-barisnya dari daftar item,
  // tanpa mengganggu STT lain yang sudah dicentang lebih dulu.
  const toggleSTT = (sttId: string) => {
    const stt = (pendingSTTs ?? []).find((s) => s.id === sttId);
    if (!stt) return;
    // Updaters stay pure (StrictMode runs them twice in dev): decide once,
    // then update both states; adding skips STT lines already present.
    const wasSelected = selectedSTTIds.has(sttId);
    const grItemIds = new Set((stt.items ?? []).map((l) => l.id));
    setSelectedSTTIds((prev) => {
      const next = new Set(prev);
      if (wasSelected) next.delete(sttId);
      else next.add(sttId);
      return next;
    });
    setItems((cur) => {
      if (wasSelected) {
        const rest = cur.filter((i) => !i.goodsReceiptItemId || !grItemIds.has(i.goodsReceiptItemId));
        return rest.length > 0 ? rest : [defaultItem()];
      }
      // Buang placeholder kosong bawaan modal sebelum menambah baris pertama.
      const base = cur.filter(
        (i) => (i.goodsReceiptItemId || i.itemName || i.rate > 0) && !(i.goodsReceiptItemId && grItemIds.has(i.goodsReceiptItemId)),
      );
      // Without a PO the rate starts from the item's VAT status; the user still compares it with the Supplier's Invoice.
      const added = receiptLinesToItems(stt).map((i) => (i.poTerms
        ? { ...i, vatTreatment: chosenOn(i.poTerms.poDate ?? '', i.vatTreatment) }
        : { ...i, taxPct: itemVatPct(inventoryItems?.find((x) => x.id === i.inventoryItemId)?.vatStatus, vat) ?? i.taxPct }));
      return [...base, ...added];
    });
  };

  const selectedParty = partyPicker.selectedParty;

  const { key: idempotencyKey } = useIdempotencyKey(isOpen);
  const mutation = useMutation({
    mutationFn: async (data: any) => {
      // Resubmit mode: perbarui payload pengajuan & kirim ulang (status → Pending).
      // Upload staged files ke referensi tertentu. Pengajuan (dokumen belum dibuat)
      // → simpan sbg lampiran 'approval_request'; saat disetujui server memindahkan
      // lampiran ke invoice yang dibuat. Gagal upload → peringatan, bukan diam.
      const uploadStaged = async (referenceType: string, referenceId: string) => {
        if (stagedFiles.length === 0 || !referenceId) return;
        const fd = new FormData();
        fd.append('referenceType', referenceType);
        fd.append('referenceId', referenceId);
        for (const f of stagedFiles) fd.append('files', f);
        try {
          await api.post('/attachments/upload', fd, {
            headers: { 'Content-Type': 'multipart/form-data' },
          });
        } catch (err: any) {
          console.warn('Upload lampiran gagal:', err);
          toast.error(
            t('invoiceForm.toastUploadFailed', { error: err?.response?.data?.error ?? err?.message ?? 'error' }),
          );
        }
      };
      if (resubmitRequestId) {
        const res = await api.put(`/approvals/requests/${resubmitRequestId}/resubmit`, { payload: data });
        await uploadStaged('approval_request', resubmitRequestId);
        return { ...res.data, resubmitted: true };
      }
      const res = await api.post('/purchase/invoices', data, { idempotencyKey });
      const invoice = res.data;
      if (invoice?.pendingApproval) {
        await uploadStaged('approval_request', invoice?.request?.id);
        return invoice;
      }
      if (invoice?.id) await uploadStaged('purchase_invoice', invoice.id);
      return invoice;
    },
    onSuccess: (result: any) => {
      if (result?.resubmitted) {
        toast.success(t('invoiceForm.toastResubmitted'));
      } else if (result?.pendingApproval) {
        toast.success(t('invoiceForm.toastPendingApproval'));
      } else {
        toast.success(t('invoiceForm.toastSaved', { number: result?.invoiceNumber ?? '' }));
      }
      queryClient.invalidateQueries({ queryKey: ['purchase-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['approval-requests'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-movements'] });
      queryClient.invalidateQueries({ queryKey: ['coa'] });
      queryClient.invalidateQueries({ queryKey: ['attachments'] });
      setInvoiceDate(todayLocal());
      setManualDueDate(null);
      setPartyId('');
      setNotes('');
      setBiayaLain(0);
      setMatchOverrideReason('');
      setBiayaLainAccountId('');
      setItems([defaultItem()]);
      setStagedFiles([]);
      setError('');
      onClose();
      const lines: { accountId?: string }[] = result?.items ?? [];
      if (result?.id && lines.some((l) => l.accountId && assetAccountIds.has(l.accountId))) onAssetsBought?.(result.id);
    },
    onError: (err: any) => setError(err.response?.data?.error || t('invoiceForm.errorSave')),
  });

  const addItem = () => setItems([...items, defaultItem('material')]);
  const addServiceItem = () => setItems([...items, defaultItem('service')]);
  const removeItem = (i: number) => setItems(items.filter((_, idx) => idx !== i));
  const updateItem = (i: number, field: keyof InvoiceItem, value: any) => {
    const next = [...items];
    if (field === 'billingMode') {
      next[i] = withBillingMode(next[i], value);
      setItems(next);
      return;
    }
    next[i] = { ...next[i], [field]: value };
    // Auto-derive timbanganDiterima when refaksi/timbanganTruk change
    if (field === 'timbanganTruk' || field === 'refaksi') {
      const truk = field === 'timbanganTruk' ? Number(value) : next[i].timbanganTruk;
      const ref = field === 'refaksi' ? Number(value) : next[i].refaksi;
      if (truk > 0) {
        next[i].timbanganDiterima = Math.max(0, truk - (ref || 0));
      }
    }
    setItems(next);
  };
  const patchItem = (i: number, patch: Partial<InvoiceItem>) =>
    setItems((cur) => cur.map((item, idx) => (idx === i ? { ...item, ...patch } : item)));
  const selectInventoryItem = (idx: number, inventoryId: string) => {
    const inv = inventoryItems?.find((i: any) => i.id === inventoryId);
    const next = [...items];
    if (inv) {
      next[idx] = { ...next[idx], inventoryItemId: inventoryId, itemName: inv.name, unit: inv.unit || 'Kg' };
    } else {
      next[idx] = { ...next[idx], inventoryItemId: '', itemName: '' };
    }
    setItems(next);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { accepted, problems } = pickAttachments(Array.from(e.target.files || []), MAX_ATTACHMENTS - stagedFiles.length);
    if (problems.length > 0) setError(problems.join(' '));
    setStagedFiles([...stagedFiles, ...accepted]);
    e.target.value = '';
  };
  const removeStagedFile = (idx: number) => setStagedFiles(stagedFiles.filter((_, i) => i !== idx));

  const lineCalcs = useMemo(() => items.map(computeLine), [items]);
  const subtotalItems = lineCalcs.reduce((s, c) => s + c.hargaAkhir, 0);
  const vatLines = lineCalcs.map((c, i) => ({ ppn: c.ppn, vatTreatment: items[i]?.vatTreatment }));
  const vatSplit = vatTotals(vatLines, vat);
  const lineWithoutTreatment = firstWithoutTreatment(vat.regime, vatLines);
  const totalPpn = lineCalcs.reduce((s, c) => s + c.ppn, 0);
  const totalPph = lineCalcs.reduce((s, c) => s + c.pph, 0);
  const totalPotongan = items.reduce((s, i) => s + (i.potonganItem || 0), 0);
  const grandTotal = subtotalItems + biayaLain;
  // Sum effective quantity (timbanganDiterima) per unit so the total stays
  // meaningful when items use different units (Kg vs Sak vs Pcs).
  const totalQtyByUnit = items.reduce<Record<string, number>>((acc, it) => {
    const q = Number(it.timbanganDiterima ?? 0);
    if (!it.itemName || q <= 0) return acc;
    const u = it.unit || 'Kg';
    acc[u] = (acc[u] ?? 0) + q;
    return acc;
  }, {});
  // Every row must be valid; at least one row must produce value.
  // rate boleh negatif (baris jasa/biaya yang mengurangi tagihan), tapi tidak boleh 0.
  const incompleteLine = incompleteLineHint(items);
  const allRowsValid = incompleteLine === null;
  // Inventory items must come in via STT/BPB; the backend rejects direct purchases,
  // so block submit here with clear guidance.
  const orphanInventoryLines = items.filter(
    (i) => i.itemType === 'material' && i.inventoryItemId && !i.goodsReceiptItemId,
  );
  const hasOrphanInventory = orphanInventoryLines.length > 0;
  // Line accounts and landed cost, as the server classifies them (E5-R10).
  const landed = useMemo(() => planLandedCost(items, biayaLain), [items, biayaLain]);
  const missingAccountLines = linesMissingAccount(items, landed.kinds, lineAccountIds);
  const biayaLainAccountMissing = landed.biayaLainNeedsAccount && !accountAllowed(biayaLainAccountId, allowedAccountIds);
  const accountsIncomplete = missingAccountLines.length > 0 || biayaLainAccountMissing || landed.unspreadable || landed.targetsIncomplete;
  // STT lines the server would refuse: above the remainder, or refaksi on a partial billing (E5-R12).
  const hasBillingIssue = items.some((i) => receiptBillingIssue(i) !== null);

  // Payload builder shared by submit and the live three-way match preview.
  const payloadItems = items.map((i, idx) => ({
    itemName: i.itemName,
    itemType: i.itemType === 'service' ? 'service' : 'product',
    inventoryItemId: i.inventoryItemId || null,
    warehouseId: i.itemType === 'material' ? (i.warehouseId || null) : null,
    description: i.description || null,
    quantity: i.timbanganDiterima > 0 ? i.timbanganDiterima : 0,
    unit: i.unit,
    rate: i.rate,
    discount: 0,
    taxPct: i.taxPct,
    vatTreatment: treatmentPayload(vat.regime, vatLines[idx]!),
    pphPct: i.pphPct,
    potonganItem: i.potonganItem,
    kualitas: i.kualitas || null,
    refaksi: i.refaksi || null,
    timbanganTruk: i.timbanganTruk || null,
    timbanganDiterima: i.timbanganDiterima || null,
    nomorMobil: i.nomorMobil?.trim() || null,
    goodsReceiptItemId: i.goodsReceiptItemId || null,
    ...billingModePayload(i),
    ...linePayloadAccount(i, landed.kinds[idx]),
  }));
  const matchItems = payloadItems.map((i) => ({
    itemName: i.itemName,
    unit: i.unit,
    quantity: i.quantity,
    timbanganDiterima: i.timbanganDiterima,
    rate: i.rate,
    discount: i.discount,
    taxPct: i.taxPct,
    potonganItem: i.potonganItem,
    goodsReceiptItemId: i.goodsReceiptItemId,
    billingMode: i.billingMode,
  }));
  const matchQuery = useMatchPreview(isOpen ? matchItems : null);
  const unpriced = new Set(items.flatMap((i) => (i.goodsReceiptItemId && i.rate === 0 ? [i.goodsReceiptItemId] : [])));
  const match = withoutUnpriced(matchQuery.data, unpriced);
  const saveQuestions = useSaveQuestions();
  // Soft match rules (E5-R11): a price above the PO tolerance or over-billing a PO line needs a
  // reason from an approval.bypass holder; anyone else is queued and the approver writes the note.
  const softVariances = softVarianceCount(matchQuery.data);
  const canOverrideMatch = cap('approval.bypass');
  const overrideReason = canOverrideMatch && softVariances > 0 ? matchOverrideReason.trim() : '';
  const overrideReasonMissing = canOverrideMatch && softVariances > 0 && overrideReason.length < MATCH_OVERRIDE_REASON_MIN;
  const submitPayload = () =>
    mutation.mutate({
      date: invoiceDate,
      dueDate,
      partyId,
      notes,
      biayaLain,
      // With STT lines biayaLain is landed cost; without them it is booked to this account.
      biayaLainAccountId: landed.biayaLainNeedsAccount ? biayaLainAccountId || null : null,
      items: payloadItems,
      matchOverrideReason: overrideReason || null,
    });
  // Allowed, but asked about once: differences from the PO/STT, unusual dates, an STT already submitted.
  const handleSave = () =>
    saveQuestions.ask(
      [
        ...unusualDates([
          { label: t('invoiceForm.invoiceDate'), value: invoiceDate, kind: 'event' },
          { label: t('invoiceForm.dueDate'), value: dueDate, kind: 'due', from: invoiceDate },
        ]),
        ...waitingQuestions(pendingSTTs ?? [], items, resubmitRequestId),
        ...matchQuestions(match),
      ],
      submitPayload,
    );
  // Legacy guard: warehouse picker validation (relevan saat direct-purchase
  // masih aktif). Sekarang STT yg handle warehouse, jadi tidak ke-trigger.
  const canSubmit =
    partyId &&
    items.length > 0 &&
    allRowsValid &&
    !hasOrphanInventory &&
    !accountsIncomplete &&
    !hasBillingIssue &&
    lineWithoutTreatment === -1 &&
    grandTotal > 0 &&
    !dueBeforeDate &&
    !overrideReasonMissing &&
    !mutation.isPending;

  /** What still stops the save, or empty while it is being sent. */
  const footerHint = (): string => {
    if (!partyId) return t('invoiceForm.footer.supplier');
    if (hasOrphanInventory) return t('invoiceForm.footerOrphan');
    if (incompleteLine) return incompleteLine;
    if (dueBeforeDate) return t('invoiceForm.dueBeforeDate');
    if (hasBillingIssue) return t('invoiceForm.footerBilling');
    if (lineWithoutTreatment !== -1) return tv('purchase.missing', { n: lineWithoutTreatment + 1 });
    if (landed.unspreadable) return t('invoiceForm.footerLandedNoBasis');
    if (landed.targetsIncomplete) return t('invoiceForm.footerLandedTargets');
    if (accountsIncomplete) return t('invoiceForm.footerAccount');
    if (!(grandTotal > 0)) return t('invoiceForm.footer.total');
    if (overrideReasonMissing) return t('threeWayMatch.override.errorReason');
    return '';
  };

  return (
    <>
      <FormDialog
        open={isOpen}
        onClose={onClose}
        size="doc"
        className="lg:max-w-6xl"
        title={t('invoiceForm.title')}
        description={t('invoiceForm.description')}
        busy={mutation.isPending}
        footer={
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-muted-foreground" aria-live="polite">
              {canSubmit ? t('invoiceForm.footerTotal', { amount: formatRupiah(grandTotal) }) : footerHint()}
            </p>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <DialogClose asChild>
                <Button variant="outline" className="h-11 sm:h-9" disabled={mutation.isPending}>
                  {t('shared.cancel')}
                </Button>
              </DialogClose>
              <Button className="h-11 sm:h-9" onClick={withValidDates(handleSave)} disabled={!canSubmit} loading={mutation.isPending}>
                {mutation.isPending ? t('shared.saving') : t('invoiceForm.submit')}
              </Button>
            </div>
          </div>
        }
      >
        <div className="grid grid-cols-1 gap-4 border-b border-border pb-4 sm:grid-cols-2 sm:gap-8">
          <div className="space-y-2">
            <Field label={t('invoiceForm.supplier')} required>
              <OptionPicker
                value={partyId}
                onChange={setPartyId}
                placeholder={t('invoiceForm.supplierPlaceholder')}
                {...partyPicker.pickerProps}
              />
            </Field>
            {selectedParty && (
              <div className="space-y-0.5 pl-1 text-xs text-muted-foreground">
                {selectedParty.email && <p>{selectedParty.email}</p>}
                {selectedParty.phone && <p>{selectedParty.phone}</p>}
                {selectedParty.address && <p>{selectedParty.address}</p>}
              </div>
            )}

            {/* "Dari STT/BPB": load items from submitted, not-yet-invoiced STTs, with the terms of their PO. */}
            {partyId && (
              <div className="rounded-lg border border-info/30 bg-info-subtle p-3">
                <label className="flex min-h-11 cursor-pointer items-start gap-2 text-sm font-medium text-info-text sm:min-h-0">
                  <Checkbox
                    className="mt-0.5"
                    checked={fromSTTMode}
                    onCheckedChange={(v) => {
                      const checked = v === true;
                      setFromSTTMode(checked);
                      if (!checked) {
                        setSelectedSTTIds(new Set());
                        setItems([defaultItem()]);
                      }
                    }}
                  />
                  {t('invoiceForm.fromReceipts')}
                </label>
                {fromSTTMode && (
                  <PendingReceiptPicker receipts={pendingSTTs ?? []} selectedIds={selectedSTTIds} onToggle={toggleSTT} ownRequestId={resubmitRequestId} />
                )}
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t('invoiceForm.invoiceDate')}>
              <DateInput value={invoiceDate} onChange={setInvoiceDate} />
            </Field>
            <Field label={t('invoiceForm.dueDate')} error={dueBeforeDate ? t('invoiceForm.dueBeforeDate') : undefined}>
              <DateInput value={dueDate} onChange={setManualDueDate} />
            </Field>
          </div>
        </div>

        <InvoiceLineEditor
          items={items}
          lineCalcs={lineCalcs}
          inventoryItems={inventoryItems}
          onUpdate={(i, field, value) => updateItem(i, field, value)}
          onPatch={patchItem}
          invoiceDate={invoiceDate}
          onSelectInventory={selectInventoryItem}
          onRemove={removeItem}
          onAddMaterial={addItem}
          onAddService={addServiceItem}
          accountOptions={lineOptions}
          assetAccountIds={assetAccountIds}
          landed={landed}
        />

        {vat.regime === 'NON_PKP' && <p className="text-xs text-muted-foreground">{tv('purchase.nonPkp')}</p>}

        <section aria-labelledby="pi-docs-title" className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 id="pi-docs-title" className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <Paperclip className="size-3" aria-hidden /> {t('invoiceForm.attachments')}
            </h3>
            <Button type="button" variant="outline" size="sm" className="h-11 sm:h-8" onClick={() => fileInputRef.current?.click()}>
              <Plus aria-hidden /> {t('invoiceForm.addFile')}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".jpg,.jpeg,.png,.webp,.pdf"
              onChange={handleFileSelect}
              className="hidden"
              tabIndex={-1}
              aria-label={t('invoiceForm.attachmentsInput')}
            />
          </div>
          {stagedFiles.length === 0 ? (
            <p className="text-xs italic text-muted-foreground">
              {t('invoiceForm.noFiles', { max: MAX_ATTACHMENTS })}
            </p>
          ) : (
            <ul className="space-y-1.5">
              {stagedFiles.map((f, i) => (
                <li key={i} className="flex items-center gap-2 rounded-lg bg-muted p-2 text-xs">
                  {f.type === 'application/pdf' ? (
                    <FileText className="size-4 text-danger-text" aria-hidden />
                  ) : (
                    <ImageIcon className="size-4 text-info-text" aria-hidden />
                  )}
                  <span className="flex-1 truncate">{f.name}</span>
                  <span className="text-muted-foreground">{(f.size / 1024).toFixed(0)} KB</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground hover:text-danger-text"
                    onClick={() => removeStagedFile(i)}
                    aria-label={t('invoiceForm.removeFile', { name: f.name })}
                  >
                    <X aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <div className="grid grid-cols-1 items-start gap-4 sm:gap-8 md:grid-cols-2">
          <Field label={t('invoiceForm.notes')}>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('invoiceForm.notesPlaceholder')} rows={4} className="resize-none" />
          </Field>
          <dl className="space-y-2 rounded-xl border border-border bg-muted p-4 text-sm" aria-label={t('invoiceForm.summary')}>
            {Object.keys(totalQtyByUnit).length > 0 && (
              <div className="flex justify-between gap-2 text-xs font-medium text-muted-foreground">
                <dt>{t('invoiceForm.totalQty')}</dt>
                <dd className="num text-right">
                  {Object.entries(totalQtyByUnit)
                    .map(([u, q]) => `${formatNumber(q, { maxDecimals: 3 })} ${u}`)
                    .join(' · ')}
                </dd>
              </div>
            )}
            <div className="flex justify-between text-xs text-muted-foreground">
              <dt>{t('invoiceForm.totalVat')}</dt>
              <dd className="num">{formatRupiah(totalPpn)}</dd>
            </div>
            {vat.regime === 'PKP' && totalPpn !== 0 && vatSplit && <PurchaseVatTotals totals={vatSplit} />}
            <div className="flex justify-between text-xs text-muted-foreground">
              <dt>{t('invoiceForm.totalPph')}</dt>
              <dd className="num">−{formatRupiah(totalPph)}</dd>
            </div>
            <div className="flex justify-between text-xs text-muted-foreground">
              <dt>{t('invoiceForm.totalDeduction')}</dt>
              <dd className="num text-danger-text">−{formatRupiah(totalPotongan)}</dd>
            </div>
            <div className="flex justify-between border-t border-border pt-2">
              <dt className="text-muted-foreground">{t('invoiceForm.itemSubtotal')}</dt>
              <dd className="num text-foreground">{formatRupiah(subtotalItems)}</dd>
            </div>
            {/* The error of the field needs the whole width: the row wraps and the dd has no box of its own. */}
            <div className="flex flex-wrap items-center gap-2">
              <dt className="flex-1 text-muted-foreground">
                <label htmlFor="pi-biaya-lain">{t('invoiceForm.otherCosts')}</label>
              </dt>
              <dd className="contents">
                <span className="text-xs text-muted-foreground" aria-hidden>{biayaLain < 0 ? '−' : '+'}</span>
                <NumberInput
                  step="0.01"
                  id="pi-biaya-lain"
                  inputMode="decimal"
                  value={biayaLain || ''}
                  onChange={(e) => setBiayaLain(Number(e.target.value) || 0)}
                  placeholder="0"
                  title={t('invoiceForm.otherCostsHint')}
                  className="num h-10 w-32 text-right md:h-9"
                />
              </dd>
            </div>
            {biayaLain !== 0 && (
              landed.biayaLainNeedsAccount ? (
                <div className="space-y-1">
                  <dt className="text-xs text-muted-foreground">
                    <label htmlFor="pi-biaya-lain-acc">{t('invoiceForm.otherCostsAccount')}</label>
                  </dt>
                  <dd>
                    <OptionPicker
                      id="pi-biaya-lain-acc"
                      aria-required
                      aria-invalid={(!!biayaLainAccountId && biayaLainAccountMissing) || undefined}
                      value={biayaLainAccountId}
                      onChange={setBiayaLainAccountId}
                      options={accountOptions ?? []}
                      loading={accountOptions === null}
                      searchable
                      placeholder={t('lineEditor.pickAccount')}
                    />
                  </dd>
                </div>
              ) : (
                <div>
                  <dt className="sr-only">{t('invoiceForm.otherCostsAccount')}</dt>
                  <dd className="text-xs text-muted-foreground">{t('invoiceForm.otherCostsLanded')}</dd>
                </div>
              )
            )}
            {vat.regime === 'PKP' && biayaLain !== 0 && (
              <div>
                <dt className="sr-only">{tv('purchase.label')}</dt>
                <dd className="text-xs text-muted-foreground">{tv('purchase.otherCosts')}</dd>
              </div>
            )}
            <div className="flex items-baseline justify-between border-t border-border pt-2.5">
              <dt className="text-sm font-semibold text-foreground">{t('invoiceForm.total')}</dt>
              <dd className="num text-xl font-bold text-primary sm:text-2xl">{formatRupiah(grandTotal)}</dd>
            </div>
          </dl>
        </div>

        {/* Inventory items must come in via STT/BPB */}
        {hasOrphanInventory && (
          <Callout tone="danger">
            <p className="font-medium">{t('invoiceForm.orphan.title')}</p>
            <p className="mt-0.5 text-xs">
              {t('invoiceForm.orphan.description')}
            </p>
            <ul className="ml-1 mt-1.5 list-inside list-disc space-y-0.5 text-xs">
              {orphanInventoryLines.map((l) => (
                <li key={l.id}>
                  <span className="font-medium">{l.itemName}</span>
                  <span>{t('invoiceForm.orphan.notLinked')}</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs">
              <Trans
                t={t}
                i18nKey="invoiceForm.orphan.solution"
                components={{ strong: <strong />, b: <span className="font-semibold" /> }}
              />
            </p>
          </Callout>
        )}

        {matchItems.some((i) => i.goodsReceiptItemId) && (
          <ThreeWayMatchPanel match={match} loading={matchQuery.isFetching} />
        )}

        {softVariances > 0 && (
          <div role="alert" className="space-y-2 rounded-lg border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
            <p className="font-medium">{t('threeWayMatch.override.title')}</p>
            <p className="text-xs">
              {t(canOverrideMatch ? 'threeWayMatch.override.bypassText' : 'threeWayMatch.override.staffText', { count: softVariances })}
            </p>
            {canOverrideMatch && (
              <Field label={t('threeWayMatch.override.reason')}>
                <Textarea
                  value={matchOverrideReason}
                  onChange={(e) => setMatchOverrideReason(e.target.value)}
                  placeholder={t('threeWayMatch.override.reasonPlaceholder')}
                  className="text-xs"
                  rows={2}
                />
              </Field>
            )}
            {overrideReasonMissing && matchOverrideReason.trim() !== '' && (
              <p className="text-xs">{t('threeWayMatch.override.errorReason')}</p>
            )}
          </div>
        )}

        <ErrorAlert message={error} />
      </FormDialog>

      {saveQuestions.dialog}
    </>
  );
};

export default PurchaseInvoiceModal;
