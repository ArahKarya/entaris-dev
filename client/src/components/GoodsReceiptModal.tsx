import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '../lib/api';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { NumberInput } from '@/components/ui/number-input';
import { ConfirmDialog, DateInput, Field, LineCheckAlert, sourceUnitConflict, StockUnitField } from '@/components/shared';
import { FormDialog } from './purchase-cash/FormDialog';
import { OptionPicker, type PickerOption as SelectOption } from './purchase-cash/OptionPicker';
import { ownItems } from '@/components/consignment/ownerItems';
import { usePartyPicker } from '@/hooks/usePartyPicker';
import { ErrorAlert, Callout } from './purchase-cash/ErrorAlert';
import { todayLocal } from '@/lib/date';
import { itemsForLine } from '@/lib/inventoryItemLists';
import { poNetPrice, sameUnit } from '@/lib/purchaseOrderCalc';
import { orderReceiptPrice, type OrderVatLine } from './purchase/purchase-vat';
import { usePurchaseVat } from './purchase/usePurchaseVat';
import { cap } from '@/lib/permissions';
import { useSaveQuestions } from '@/hooks/useSaveQuestions';
import { unusualDates } from '@/lib/unusual-dates';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { useLineCheck } from '@/hooks/useLineCheck';

const UNITS = ['Kg', 'Ton', 'Sak', 'Liter', 'Pcs', 'Box', 'Unit', 'Set', 'Meter'];
/** Same minimum as the server (routes/goodsReceipts.ts). */
const OVER_RECEIPT_REASON_MIN = 10;

/** A line of the chosen PO: auto link by item, and what is left to receive on it. */
interface PoItemRef {
  id: string;
  inventoryItemId: string | null;
  unit: string;
  /**
   * receiptQtyLimit (ordered qty plus the server's receipt tolerance; quantity when absent) −
   * qtyReceived when the PO was loaded (the server re-checks under a lock).
   */
  remaining: number;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

const toPoItemRef = (i: GoodsReceiptSourcePO['items'][number]): PoItemRef => ({
  id: i.id,
  inventoryItemId: i.inventoryItemId ?? null,
  unit: i.unit,
  remaining: round3(Number(i.receiptQtyLimit ?? i.quantity) - Number(i.qtyReceived ?? 0)),
});

interface GRItem {
  id: string;
  inventoryItemId: string;
  warehouseId: string;
  itemName: string;
  quantity: number;
  unit: string;
  description: string;
  /** Set when the line was prefilled from a PO line (bumps its qtyReceived). */
  purchaseOrderItemId?: string;
  /** PO the line was prefilled from; the PO-line link is sent only while the STT still points at it. */
  sourcePurchaseOrderId?: string;
  /**
   * Harga sementara per satuan yang diketik user: wajib untuk item yang belum punya harga rata-rata (item baru).
   * Kosong pada baris PO = harga PO (poPrice). Invoice Pembelian mengoreksinya.
   */
  estimatedCost?: number;
  /** The PO line the price came from: it applies only in that unit and to that item (or any item). */
  poPrice?: { unit: string; inventoryItemId: string | null; net: number; vat: OrderVatLine };
}

const defaultItem = (): GRItem => ({
  id: crypto.randomUUID(),
  inventoryItemId: '',
  warehouseId: '',
  itemName: '',
  quantity: 0,
  unit: 'Kg',
  description: '',
});

/** PO (GET /purchase-orders/:id) to receive against — "Buat STT dari PO". */
export interface GoodsReceiptSourcePO {
  id: string;
  partyId: string | null;
  /** Destination warehouse of the PO — default for every prefilled line. */
  warehouseId?: string | null;
  items: Array<OrderVatLine & {
    id: string;
    inventoryItemId: string | null;
    itemName: string;
    unit: string;
    quantity: number | string;
    qtyReceived: number | string;
    /** Most an STT may bring the line to: quantity plus the receipt tolerance (GET /purchase-orders/:id). */
    receiptQtyLimit?: number | string;
    description?: string | null;
    /** Harga perkiraan baris PO; setelah diskon menjadi harga sementara baris STT. */
    estimatedRate?: number | string | null;
    /** Diskon baris PO dalam persen. */
    discount?: number | string | null;
  }>;
}

interface Props {
  onClose: () => void;
  /** Prefill supplier, PO and the PO's outstanding lines (remaining qty). */
  initialPurchaseOrder?: GoodsReceiptSourcePO | null;
}

/** The line is still in the PO line's unit and for its item (or the PO line has none). */
const poPriceFits = (it: GRItem): boolean =>
  !!it.poPrice && sameUnit(it.unit, it.poPrice.unit) && (!it.poPrice.inventoryItemId || it.poPrice.inventoryItemId === it.inventoryItemId);

/** True when the user has not entered anything on the line yet (its warehouse can come from the PO). */
const isBlankLine = (it: GRItem) => !it.inventoryItemId && !it.itemName.trim() && !(it.quantity > 0) && !it.description.trim();

/** Outstanding PO lines → STT lines (warehouse defaults to the PO destination). */
function itemsFromPO(po: GoodsReceiptSourcePO): GRItem[] {
  const lines = po.items
    .map((it) => ({ it, remaining: Number(it.quantity) - Number(it.qtyReceived ?? 0) }))
    .filter(({ remaining }) => remaining > 0)
    .map(({ it, remaining }) => {
      const net = poNetPrice(it);
      return {
        ...defaultItem(),
        warehouseId: po.warehouseId ?? '',
        inventoryItemId: it.inventoryItemId ?? '',
        itemName: it.itemName,
        unit: it.unit,
        quantity: Math.round(remaining * 1000) / 1000,
        description: it.description ?? '',
        purchaseOrderItemId: it.id,
        sourcePurchaseOrderId: po.id,
        poPrice: net > 0 ? { unit: it.unit, inventoryItemId: it.inventoryItemId ?? null, net, vat: it } : undefined,
      };
    });
  return lines.length > 0 ? lines : [defaultItem()];
}

// Pull current logged-in user's full name from localStorage to auto-fill
// "Penerima". Staff yang buat STT = orang yang menerima barang fisik —
// tidak perlu ketik manual setiap kali.
function getCurrentUserName(): string {
  try {
    const u = JSON.parse(localStorage.getItem('user') || 'null');
    return u?.fullName ?? '';
  } catch {
    return '';
  }
}

const GoodsReceiptModal: React.FC<Props> = ({ onClose, initialPurchaseOrder = null }) => {
  const { t } = useTranslation('purchasing');
  const { t: tk } = useTranslation('consignment');
  const queryClient = useQueryClient();
  const questions = useSaveQuestions();
  const today = todayLocal();

  const [date, setDate] = useState(today);
  const { regime } = usePurchaseVat(date);
  const [partyId, setPartyId] = useState(initialPurchaseOrder?.partyId ?? '');
  const [purchaseOrderId, setPurchaseOrderId] = useState(initialPurchaseOrder?.id ?? '');
  const [nomorMobil, setNomorMobil] = useState('');
  const [driverName, setDriverName] = useState('');
  // Read-only — derived dari user login. setRecipientName tidak dipakai
  // tapi tetap di-keep untuk konsistensi useState pattern.
  const [recipientName, _setRecipientName] = useState(() => getCurrentUserName());
  const [notes, setNotes] = useState('');
  const [isCustomerOwned, setIsCustomerOwned] = useState(false);
  const [items, setItems] = useState<GRItem[]>(() =>
    initialPurchaseOrder ? itemsFromPO(initialPurchaseOrder) : [defaultItem()],
  );
  const [error, setError] = useState('');
  // New lines go to the warehouse of the PO, as its own lines do.
  const [poWarehouseId, setPoWarehouseId] = useState(initialPurchaseOrder?.warehouseId ?? '');
  const lineCheck = useLineCheck(items, {
    isBlank: isBlankLine,
    missing: (it) => [!it.inventoryItemId && 'item', !it.warehouseId && 'warehouse', !(it.quantity > 0) && 'qty'],
    labels: { item: t('receiptForm.columns.item'), warehouse: t('receiptForm.columns.warehouse'), qty: t('receiptForm.columns.qty') },
  });
  const [loadingPO, setLoadingPO] = useState(false);
  // PO lines waiting for the user to confirm replacing lines they already typed.
  const [poItemRefs, setPoItemRefs] = useState<PoItemRef[]>(() => (initialPurchaseOrder?.items ?? []).map(toPoItemRef));
  const [overReceiptReason, setOverReceiptReason] = useState('');
  // The server takes a reason only from approval.bypass holders (owner decision #6).
  const canReceiveOver = cap('approval.bypass');
  const [pendingPOLines, setPendingPOLines] = useState<{ poNumber: string; lines: GRItem[] } | null>(null);

  /**
   * Picking a PO loads its outstanding lines so the receipt links to the PO
   * lines and updates their qtyReceived.
   */
  const handlePickPO = async (id: string) => {
    setPurchaseOrderId(id);
    if (!id) {
      setPoItemRefs([]);
      setPoWarehouseId('');
      return;
    }
    setLoadingPO(true);
    try {
      const { data: po } = await api.get(`/purchase-orders/${id}`);
      const source: GoodsReceiptSourcePO = {
        id: po.id,
        partyId: po.partyId ?? null,
        warehouseId: po.warehouseId ?? null,
        items: po.items ?? [],
      };
      setPoItemRefs(source.items.map(toPoItemRef));
      setPoWarehouseId(source.warehouseId ?? '');
      const lines = itemsFromPO(source);
      if (!lines.some((l) => l.purchaseOrderItemId)) {
        toast.info(t('receiptForm.toastFullyReceived', { number: po.poNumber }));
        return;
      }
      if (items.every(isBlankLine)) {
        setItems(lines);
      } else {
        setPendingPOLines({ poNumber: po.poNumber, lines });
      }
    } catch {
      toast.error(t('receiptForm.errorLoadPO'));
    } finally {
      setLoadingPO(false);
    }
  };

  const partyPicker = usePartyPicker({ type: isCustomerOwned ? 'Customer' : 'Supplier', selectedId: partyId || null });

  const { data: inventoryItems } = useQuery({
    queryKey: ['inventory-items-gr'],
    queryFn: async () => {
      const res = await api.get('/inventory/items?limit=500');
      return res.data.data ?? res.data;
    },
  });

  const { data: warehouses } = useQuery({
    queryKey: ['warehouses-active'],
    queryFn: async () => {
      const res = await api.get('/warehouses');
      const all = res.data.data ?? res.data;
      return (all as any[]).filter((w: any) => w.isActive);
    },
  });

  const { data: openPOs } = useQuery({
    queryKey: ['purchase-orders-open', partyId],
    queryFn: async () => {
      try {
        // open=1 leaves out short-closed POs ("Tutup PO"); closedAt check is a fallback.
        const res = await api.get('/purchase-orders?status=Submitted&open=1&limit=100');
        const all = res.data.data ?? res.data;
        return (all as any[]).filter((po: any) => !po.closedAt && (!po.partyId || po.partyId === partyId));
      } catch {
        return [];
      }
    },
    enabled: !!partyId,
  });

  const poOptions: SelectOption[] = [
    { value: '', label: t('receiptForm.noPOStandalone') },
    ...((openPOs ?? []).map((po: any) => ({
      value: po.id,
      label: po.partyId ? po.poNumber : t('receiptForm.generalPOOption', { number: po.poNumber }),
    })) as SelectOption[]),
  ];

  const itemOptions: Array<{ value: string; label: string; isActive: boolean; meta: { unit: string; avgCost: number; name: string } }> =
    ownItems((inventoryItems ?? []) as Array<{ id: string; code: string; name: string; unit: string; averageCost?: number | string | null; isActive?: boolean; consignmentOwnerId?: string | null }>).map((i) => ({
      value: i.id,
      label: `${i.code} · ${i.name}`,
      isActive: i.isActive !== false,
      meta: { unit: i.unit, avgCost: Number(i.averageCost ?? 0), name: i.name },
    }));

  const warehouseOptions: SelectOption[] = (warehouses ?? []).map((w: any) => ({ value: w.id, label: w.name }));

  /** Item belum punya harga rata-rata (belum pernah ada stok masuk) → butuh Harga perkiraan. */
  const needsEstimate = (it: GRItem): boolean => {
    if (isCustomerOwned || !it.inventoryItemId) return false;
    const meta = itemOptions.find((o) => o.value === it.inventoryItemId)?.meta;
    return !!meta && !(meta.avgCost > 0);
  };

  /** PO line whose net price is the line's provisional cost: still linked to the chosen PO, same unit and item. */
  const poPriceApplies = (it: GRItem): boolean =>
    !isCustomerOwned && !!purchaseOrderId && !!it.purchaseOrderItemId && it.sourcePurchaseOrderId === purchaseOrderId && poPriceFits(it);

  /** What the PO line gives on the date of the STT; undefined when it does not price this line. */
  const orderPrice = (it: GRItem): number | undefined =>
    it.poPrice && poPriceFits(it) ? orderReceiptPrice(it.poPrice.net, it.poPrice.vat, regime) : undefined;
  /** The price shown: typed by the user, else from the PO. */
  const unitPrice = (it: GRItem): number | undefined => it.estimatedCost ?? orderPrice(it);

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
            }
          : it,
      ),
    );
  };

  const updateItem = (idx: number, patch: Partial<GRItem>) => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  };

  const addItem = () => setItems((prev) => [...prev, { ...defaultItem(), warehouseId: poWarehouseId }]);
  const removeItem = (idx: number) =>
    setItems((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));

  /**
   * The PO line a line is received on: its own link while the STT still points at the PO it came
   * from, else the PO line with the same inventory item (unique candidate only; ambiguous → null,
   * the backend rejects with a clear message).
   */
  const poLineOf = (it: GRItem): string | null => {
    if (isCustomerOwned || !purchaseOrderId) return null;
    if (it.purchaseOrderItemId && it.sourcePurchaseOrderId === purchaseOrderId) return it.purchaseOrderItemId;
    const c = poItemRefs.filter((r) => r.inventoryItemId && r.inventoryItemId === it.inventoryItemId);
    return c.length === 1 ? c[0].id : null;
  };

  // Qty of this STT per PO line (lines on one PO line summed, as the server counts them).
  const incomingByPoLine = new Map<string, number>();
  for (const it of items) {
    const line = poLineOf(it);
    if (line && it.quantity > 0) incomingByPoLine.set(line, round3((incomingByPoLine.get(line) ?? 0) + Number(it.quantity)));
  }
  const poRefOf = (it: GRItem) => {
    const line = poLineOf(it);
    return line ? poItemRefs.find((r) => r.id === line) : undefined;
  };
  const isOverPo = (ref: PoItemRef | undefined) => !!ref && (incomingByPoLine.get(ref.id) ?? 0) > ref.remaining;
  const anyOverPo = poItemRefs.some(isOverPo);
  /** A line of an STT against a PO that resolves to no PO line: the server refuses it (GR_PO_LINE_REQUIRED). */
  const isOffPo = (it: GRItem) => !isCustomerOwned && !!purchaseOrderId && !!it.inventoryItemId && !poLineOf(it);

  const { key: idempotencyKey } = useIdempotencyKey();
  const mutation = useMutation({
    mutationFn: (data: any) => api.post('/goods-receipts', data, { idempotencyKey }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['goods-receipts'] });
      // STT linked to a PO bumps its qtyReceived → receipt status changes.
      queryClient.invalidateQueries({ queryKey: ['purchase-orders'] });
      queryClient.invalidateQueries({ queryKey: ['purchase-order-detail'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['stock-movements'] });
      toast.success(t('receiptForm.toastSaved'));
      onClose();
    },
    onError: (err: any) => setError(err.response?.data?.error || t('receiptForm.errorSave')),
  });

  const handleSubmit = () => {
    setError('');
    if (!partyId) return setError(isCustomerOwned ? tk('receipt.errorOwner') : t('receiptForm.errorSupplier'));
    if (!date) return setError(t('receiptForm.errorDate'));
    if (lineCheck.refuses()) return;
    const validItems = lineCheck.filled;
    if (validItems.length === 0) return setError(t('receiptForm.errorItems'));
    const missingPrice = validItems.find((it) => needsEstimate(it) && !((unitPrice(it) ?? 0) > 0));
    if (missingPrice) return setError(t('receiptForm.errorEstimatedCost', { name: missingPrice.itemName }));
    const offPo = validItems.find(isOffPo);
    if (offPo) return setError(t('receiptForm.overReceipt.errorOffPo', { name: offPo.itemName }));
    const reason = canReceiveOver && anyOverPo ? overReceiptReason.trim() : '';
    if (reason && reason.length < OVER_RECEIPT_REASON_MIN) return setError(t('receiptForm.overReceipt.errorReason'));

    questions.ask(unusualDates([{ label: t('receiptForm.date'), value: date, kind: 'event' }]), () => mutation.mutate({
      date,
      partyId,
      purchaseOrderId: isCustomerOwned ? null : (purchaseOrderId || null),
      isCustomerOwned,
      nomorMobil: nomorMobil.trim() || null,
      driverName: driverName.trim() || null,
      recipientName: recipientName.trim() || null,
      notes: notes.trim() || null,
      items: validItems.map((it) => ({
        inventoryItemId: it.inventoryItemId,
        warehouseId: it.warehouseId,
        itemName: it.itemName,
        quantity: Number(it.quantity),
        unit: it.unit,
        // Harga aktual di-set di PI nanti. Baris PO: hanya harga yang diketik user yang dikirim; tanpa itu 0,
        // dan server memakai harga PO ditambah PPN yang tidak dikreditkan. Item baru tanpa averageCost:
        // kirim Harga perkiraan. Selain itu 0: server memakai averageCost.
        lockedUnitCost: Number((poPriceApplies(it) ? it.estimatedCost : needsEstimate(it) ? unitPrice(it) : 0) ?? 0),
        description: it.description.trim() || null,
        purchaseOrderItemId: poLineOf(it),
      })),
      overReceiptReason: reason || null,
    }));
  };

  const cellLabel = 'text-xs font-medium text-muted-foreground md:sr-only';

  return (
    <FormDialog
      open
      onClose={onClose}
      title={t('receiptForm.title')}
      description={t('receiptForm.description')}
      size="doc"
      className="lg:max-w-5xl"
      busy={mutation.isPending}
      submitLabel={t('receiptForm.submit')}
      onSubmit={handleSubmit}
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Field label={t('receiptForm.date')} required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label={isCustomerOwned ? tk('receipt.owner') : t('receiptForm.supplier')} required className="sm:col-span-2">
          <OptionPicker {...partyPicker.pickerProps} value={partyId} onChange={setPartyId} placeholder={isCustomerOwned ? tk('receipt.ownerPlaceholder') : t('receiptForm.supplierPlaceholder')} />
        </Field>
      </div>

      {/* eslint-disable-next-line jsx-a11y/label-has-associated-control -- wraps a Checkbox (button role) */}
      <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-info/30 bg-info-subtle px-3 py-2.5 sm:min-h-0">
        <Checkbox
          className="mt-0.5"
          checked={isCustomerOwned}
          onCheckedChange={(v) => {
            const checked = v === true;
            setIsCustomerOwned(checked);
            if (checked) setPurchaseOrderId('');
            // The goods are of a Customer, or bought from a Supplier; a party can be both.
            if (partyPicker.selectedParty?.partyType !== 'Both') setPartyId('');
          }}
        />
        <span>
          <span className="text-sm font-medium text-info-text">{t('receiptForm.customerOwned')}</span>
          <span className="mt-0.5 block text-xs text-info-text">
            {t('receiptForm.customerOwnedHint')}
          </span>
        </span>
      </label>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Field label={t('receiptForm.poOptional')}>
          {isCustomerOwned ? (
            <Input value={t('receiptForm.poNotApplicable')} disabled readOnly />
          ) : (
            <OptionPicker
              options={poOptions}
              value={purchaseOrderId}
              onChange={(v) => void handlePickPO(v)}
              placeholder={loadingPO ? t('receiptForm.loadingPOLines') : t('receiptForm.noPO')}
            />
          )}
        </Field>
        <Field label={t('receiptForm.vehicleNo')}>
          <Input value={nomorMobil} onChange={(e) => setNomorMobil(e.target.value)} placeholder={t('receiptForm.vehicleNoPlaceholder')} className="font-mono uppercase" />
        </Field>
        <Field label={t('receiptForm.driver')}>
          <Input value={driverName} onChange={(e) => setDriverName(e.target.value)} />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t('receiptForm.recipient')} hint={t('receiptForm.recipientHint')}>
          <Input value={recipientName} readOnly className="cursor-not-allowed bg-muted text-muted-foreground" />
        </Field>
        <Field label={t('receiptForm.notes')}>
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>

      {/* Subtotal tidak ditampilkan di STT; harga sementara hanya untuk baris PO dan item baru, harga aktual diisi di Invoice. */}
      <section aria-labelledby="gr-items-title" className="overflow-hidden rounded-xl border border-border">
        <h3 id="gr-items-title" className="bg-muted px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('receiptForm.itemsTitle', { count: items.length })}
        </h3>
        <div className="space-y-2 p-2">
          <div className="hidden grid-cols-12 gap-2 px-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground md:grid" aria-hidden>
            <div className="col-span-3">{t('receiptForm.columns.item')}</div>
            <div className="col-span-3">{t('receiptForm.columns.warehouse')}</div>
            <div className="col-span-2 text-right">{t('receiptForm.columns.qty')}</div>
            <div className="col-span-1">{t('receiptForm.columns.unit')}</div>
            <div className="col-span-2">{t('receiptForm.columns.description')}</div>
            <div className="col-span-1" />
          </div>
          {items.map((it, idx) => {
            const n = idx + 1;
            const required = needsEstimate(it);
            const priced = poPriceApplies(it);
            const costText = required ? 'text-warning-text' : 'text-muted-foreground';
            const poRef = poRefOf(it);
            const over = isOverPo(poRef);
            const offPo = isOffPo(it);
            const poStockUnit = sourceUnitConflict(poRef?.unit, it.inventoryItemId, inventoryItems);
            return (
              <div
                key={it.id}
                role="group"
                aria-label={t('receiptForm.itemRow', { n })}
                className="grid grid-cols-1 items-start gap-2 rounded-lg border border-border p-2 md:grid-cols-12 md:border-0 md:border-b md:rounded-none md:last:border-0"
              >
                <div className="flex flex-col gap-1 md:col-span-3">
                  <label htmlFor={`gr-item-${it.id}`} className={cellLabel}>{t('receiptForm.columns.item')}</label>
                  <OptionPicker
                    id={`gr-item-${it.id}`}
                    options={itemsForLine(itemOptions, it.inventoryItemId)}
                    value={it.inventoryItemId}
                    onChange={(v) => onItemPick(idx, v)}
                    placeholder={t('receiptForm.itemPlaceholder')}
                    aria-invalid={lineCheck.isMissing(idx, 'item') || undefined}
                  />
                </div>
                <div className="flex flex-col gap-1 md:col-span-3">
                  <label htmlFor={`gr-wh-${it.id}`} className={cellLabel}>{t('receiptForm.columns.warehouse')}</label>
                  <OptionPicker
                    id={`gr-wh-${it.id}`}
                    options={warehouseOptions}
                    value={it.warehouseId}
                    onChange={(v) => updateItem(idx, { warehouseId: v })}
                    placeholder={t('receiptForm.warehousePlaceholder')}
                    aria-invalid={lineCheck.isMissing(idx, 'warehouse') || undefined}
                  />
                </div>
                <div className="flex flex-col gap-1 md:col-span-2">
                  <label htmlFor={`gr-qty-${it.id}`} className={cellLabel}>{t('receiptForm.columns.qty')}</label>
                  <NumberInput
                    id={`gr-qty-${it.id}`}
                    step="0.001"
                    inputMode="decimal"
                    value={it.quantity || ''}
                    onChange={(e) => updateItem(idx, { quantity: Number(e.target.value) })}
                    aria-describedby={poRef || offPo ? `gr-qty-po-${it.id}` : undefined}
                    aria-invalid={over || offPo || lineCheck.isMissing(idx, 'qty') || undefined}
                    className="num h-10 text-right md:h-9"
                  />
                  {poRef && (
                    <span id={`gr-qty-po-${it.id}`} className={`text-right text-xs ${over ? 'font-medium text-warning-text' : 'text-muted-foreground'}`}>
                      {t(over ? 'receiptForm.overReceipt.lineOver' : 'receiptForm.overReceipt.lineRemaining', { qty: poRef.remaining, unit: poRef.unit })}
                    </span>
                  )}
                  {offPo && (
                    <span id={`gr-qty-po-${it.id}`} className="text-right text-xs font-medium text-warning-text">
                      {t('receiptForm.overReceipt.lineOffPo')}
                    </span>
                  )}
                </div>
                <div className="flex flex-col gap-1 md:col-span-1">
                  <label htmlFor={`gr-unit-${it.id}`} className={cellLabel}>{t('receiptForm.columns.unit')}</label>
                  <StockUnitField
                    id={`gr-unit-${it.id}`}
                    inventoryItemId={it.inventoryItemId}
                    stockItems={inventoryItems}
                    unit={it.unit}
                    onChange={(v) => updateItem(idx, { unit: v })}
                    blockedBy={poStockUnit ? `gr-po-unit-${it.id}` : undefined}
                  >
                    <OptionPicker
                      id={`gr-unit-${it.id}`}
                      options={UNITS.map((u) => ({ value: u, label: u }))}
                      searchable={false}
                      value={it.unit}
                      onChange={(v) => updateItem(idx, { unit: v })}
                    />
                  </StockUnitField>
                </div>
                <div className="flex flex-col gap-1 md:col-span-2">
                  <label htmlFor={`gr-desc-${it.id}`} className={cellLabel}>{t('receiptForm.columns.description')}</label>
                  <Input
                    id={`gr-desc-${it.id}`}
                    value={it.description}
                    onChange={(e) => updateItem(idx, { description: e.target.value })}
                    placeholder={t('receiptForm.descriptionPlaceholder')}
                  />
                </div>
                {poRef && poStockUnit && (
                  <p id={`gr-po-unit-${it.id}`} className="rounded-md bg-warning-subtle px-2 py-2 text-xs text-warning-text md:col-span-12">
                    {t('receiptForm.poUnitConflict', { unit: poRef.unit, stockUnit: poStockUnit })}
                  </p>
                )}
                {(required || priced) && (
                  <div
                    className={`flex flex-col gap-1 rounded-md px-2 py-2 md:col-span-12 md:flex-row md:items-center md:gap-3 ${
                      required ? 'bg-warning-subtle' : 'bg-muted'
                    }`}
                  >
                    <label htmlFor={`gr-cost-${it.id}`} className={`text-xs font-medium md:whitespace-nowrap ${costText}`}>
                      {required ? (
                        <>
                          {t('receiptForm.estimatedCost')} <span aria-hidden>*</span>
                        </>
                      ) : (
                        t('receiptForm.poCost')
                      )}
                    </label>
                    <NumberInput
                      id={`gr-cost-${it.id}`}
                      step="0.01"
                      inputMode="decimal"
                      value={unitPrice(it) || ''}
                      onChange={(e) => updateItem(idx, { estimatedCost: Number(e.target.value) })}
                      aria-describedby={`gr-cost-hint-${it.id}`}
                      required={required}
                      className="num h-10 text-right md:h-9 md:w-48"
                    />
                    <span id={`gr-cost-hint-${it.id}`} className={`text-xs ${costText}`}>
                      {required
                        ? t('receiptForm.estimatedCostHint', { unit: it.unit })
                        : t((orderPrice(it) ?? 0) > (it.poPrice?.net ?? 0) ? 'receiptForm.poCostHintVat' : 'receiptForm.poCostHint', { unit: it.unit })}
                    </span>
                  </div>
                )}
                <div className="flex md:col-span-1 md:justify-center md:row-start-1 md:col-start-12">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-touch"
                    className="w-full text-muted-foreground hover:text-danger-text md:size-9 md:w-9"
                    onClick={() => removeItem(idx)}
                    disabled={items.length === 1}
                    aria-label={t('receiptForm.removeItem', { n })}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
        <div className="border-t border-border px-3 py-2">
          <Button type="button" variant="ghost" size="sm" className="h-11 sm:h-8" onClick={addItem}>
            <Plus aria-hidden /> {t('receiptForm.addRow')}
          </Button>
        </div>
      </section>

      {anyOverPo && (
        <div role="alert" className="space-y-2 rounded-lg border border-warning/30 bg-warning-subtle p-3 text-sm text-warning-text">
          <p className="font-medium">{t('receiptForm.overReceipt.title')}</p>
          <p className="text-xs">{t(canReceiveOver ? 'receiptForm.overReceipt.bypassText' : 'receiptForm.overReceipt.staffText')}</p>
          {canReceiveOver && (
            <Field label={t('receiptForm.overReceipt.reason')}>
              <Textarea
                value={overReceiptReason}
                onChange={(e) => setOverReceiptReason(e.target.value)}
                placeholder={t('receiptForm.overReceipt.reasonPlaceholder')}
                className="text-xs"
                rows={2}
              />
            </Field>
          )}
        </div>
      )}

      <LineCheckAlert messages={lineCheck.messages} />
      <ErrorAlert message={error} />

      <Callout tone="warning" icon={<span className="sr-only">{t('receiptForm.noteLabel')}</span>}>
        <strong>{t('receiptForm.noteLabel')}</strong> {t('receiptForm.costNote')}
      </Callout>
      <ConfirmDialog
        open={!!pendingPOLines}
        onOpenChange={(open) => { if (!open) setPendingPOLines(null); }}
        title={t('receiptForm.replaceLines.title')}
        description={
          pendingPOLines
            ? t('receiptForm.replaceLines.description', {
                count: pendingPOLines.lines.length,
                number: pendingPOLines.poNumber,
              })
            : undefined
        }
        confirmLabel={t('receiptForm.replaceLines.confirm')}
        onConfirm={() => {
          if (pendingPOLines) setItems(pendingPOLines.lines);
          setPendingPOLines(null);
        }}
      />
      {questions.dialog}
    </FormDialog>
  );
};

export default GoodsReceiptModal;
