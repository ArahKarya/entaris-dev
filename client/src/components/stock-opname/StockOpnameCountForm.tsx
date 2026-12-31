/**
 * Stock opname count entry (E3-R11). The system stock is the warehouse stock as of the count date
 * (GET /stock-opname/system-stock), loaded again right before submit. Only the lines the user filled
 * in are sent, each with the system stock the form showed; the server answers 409
 * OPNAME_STOCK_CHANGED when that moved, and the form marks those lines and reloads.
 * An unfinished count is saved as a draft instead and continued in OpnameDraftForm.
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import api from '@/lib/api';
import { useIdempotencyKey } from '@/hooks/useIdempotencyKey';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DateInput, Field, LoadError, LoadingState, PageHeader } from '@/components/shared';
import { WarehouseSelectField } from '@/components/overlays/WarehouseSelectField';
import { useUnreadableRows } from '@/hooks/useUnreadableRows';
import { todayLocal } from '@/lib/date';
import { subKey } from '@/lib/idempotency';
import { discardChangesThen, useUnsavedChanges } from '@/lib/unsavedChanges';
import { ConsignmentOwnerField } from '@/components/consignment/ConsignmentOwnerField';
import { OpnameCountSheet } from './OpnameCountSheet';
import { OpnameLimitNote } from './OpnameLimitNote';
import { missingReasons } from './opnameLimit';
import { OpnamePostDialog } from './OpnamePostDialog';
import { useOpnameLimits } from './useOpnameLimits';
import {
  buildDraftLines,
  buildSubmitLines,
  findStaleLines,
  qty,
  unreadableItems,
  type StaleLine,
  type SystemStockRow,
} from './opnameCount';

interface SystemStockResponse {
  warehouseId: string;
  date: string;
  items: SystemStockRow[];
}

interface OpnameErrorBody {
  error?: string;
  code?: string;
  items?: { itemId: string; expectedSystemStock: string | number; systemStock: string | number }[];
}

interface OpenDraft { id: string; draftNumber: string; ownerParty?: { id: string } | null }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface Props {
  breadcrumb: React.ReactNode;
  /** Without it the count can only be saved as a draft. */
  canPost: boolean;
  /** A posted count waits for approval (no approval.bypass). */
  waits?: boolean;
  /** The warehouse to start with, instead of the default one. */
  startWarehouseId?: string;
  onBack: () => void;
  onSuccess: () => void;
  /** Opens a saved draft. */
  onDraft: (id: string) => void;
}

export function StockOpnameCountForm({ breadcrumb, canPost, waits = false, startWarehouseId = '', onBack, onSuccess, onDraft }: Props) {
  const { t } = useTranslation('inventory');
  const { t: tc } = useTranslation('stockCount');
  const { t: tk } = useTranslation('consignment');
  const [date, setDate] = useState(todayLocal());
  const [warehouseId, setWarehouseId] = useState(startWarehouseId);
  /** The Customer whose consigned goods are counted; empty = our own goods. */
  const [ownerPartyId, setOwnerPartyId] = useState('');
  const [notes, setNotes] = useState('');
  const [actualStocks, setActualStocks] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const { unreadable, report, clear: clearUnreadable } = useUnreadableRows();
  // Lines whose system stock moved since the user saw it (reload before submit, or a 409).
  const [staleLines, setStaleLines] = useState<Record<string, StaleLine>>({});
  const [busy, setBusy] = useState<'submit' | 'draft' | null>(null);
  const { key: idempotencyKey } = useIdempotencyKey();
  const submitting = busy === 'submit';
  const counted = Object.values(actualStocks).some((v) => v.trim() !== '') || Object.keys(unreadable).length > 0;
  useUnsavedChanges(counted || notes !== '', { inQuery: true });
  const [confirming, setConfirming] = useState(false);

  const validDate = ISO_DATE.test(date);
  const owner = ownerPartyId ? { ownerPartyId } : {};
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['stock-opname-system-stock', warehouseId, date, ownerPartyId],
    queryFn: () => api
      .get<SystemStockResponse>('/stock-opname/system-stock', { params: { warehouseId, date, ...owner } })
      .then((r) => r.data),
    enabled: Boolean(warehouseId) && validDate,
  });
  const rows = useMemo(() => data?.items ?? [], [data]);
  const { limits, refetch: refetchLimits } = useOpnameLimits(warehouseId, date, validDate, ownerPartyId !== '');

  // A warehouse has at most one open draft per owner: point to it before the count is typed a second time.
  const { data: openDrafts } = useQuery({
    queryKey: ['stock-opname', 'open-drafts', warehouseId],
    queryFn: async () => (await api.get<{ data?: OpenDraft[] }>('/stock-opname/drafts', { params: { warehouseId, status: 'Draft', limit: 200 } })).data.data ?? [],
    enabled: Boolean(warehouseId),
  });
  const openDraft = openDrafts?.find((d) => (d.ownerParty?.id ?? '') === ownerPartyId);

  const handleActualChange = (itemId: string, value: string) => {
    setActualStocks((prev) => ({ ...prev, [itemId]: value }));
    // Editing a marked line means the user checked it again.
    setStaleLines((prev) => {
      if (!(itemId in prev)) return prev;
      const { [itemId]: _checked, ...rest } = prev;
      return rest;
    });
  };

  /** Marks the lines a 409 listed and reloads the system stock. */
  const handleStockChanged = (body: OpnameErrorBody) => {
    const marked: Record<string, StaleLine> = {};
    for (const line of body.items ?? []) {
      marked[line.itemId] = { expectedSystemStock: Number(line.expectedSystemStock), systemStock: Number(line.systemStock) };
    }
    setStaleLines(marked);
    toast.error(t('stockOpnameCountForm.toast.stockChanged', { count: Object.keys(marked).length }));
    void refetch();
  };

  /** Whether there is anything to send; says what is missing. */
  const isReady = (): boolean => {
    const names = unreadableItems(rows, unreadable);
    if (!warehouseId) toast.error(t('stockOpnameCountForm.toast.warehouseRequired'));
    else if (names) toast.error(t('stockOpnameCountForm.toast.unreadable', { names }));
    else if (buildSubmitLines(rows, actualStocks).length === 0) toast.error(t('stockOpnameCountForm.toast.noItems'));
    else return true;
    return false;
  };

  const handleSaveDraft = async () => {
    if (!isReady()) return;
    setBusy('draft');
    try {
      const { data: draft } = await api.post<{ id: string }>('/stock-opname/drafts', {
        date, warehouseId, ...owner, notes: notes || null, items: buildDraftLines(rows, actualStocks, staleLines, reasons),
      }, { idempotencyKey: subKey(idempotencyKey, 'draft') });
      toast.success(t('opnameDraft.toast.saved'));
      onDraft(draft.id);
    } catch (err: unknown) {
      const body = (err as { response?: { data?: OpnameErrorBody } }).response?.data;
      toast.error(body?.error || t('opnameDraft.toast.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  /** Reads the stock again and, when no line moved, asks before anything is posted. */
  const handleSubmit = async () => {
    if (!isReady()) return;
    const missing = missingReasons(rows, actualStocks, limits, (itemId) => reasons[itemId] ?? '');
    if (missing.length > 0) {
      const names = missing.map((r) => r.name).join(', ');
      toast.error(ownerPartyId ? tk('count.reasonMissing', { names }) : tc('post.reasonMissing', { names }));
      return;
    }

    setBusy('submit');
    try {
      // A line that moved since the form showed it is marked for the user to check instead of being sent.
      // Stock that moves while the question is open is refused by the server (409).
      const fresh = await refetch();
      if (fresh.isError || !fresh.data) {
        toast.error(t('stockOpnameCountForm.toast.loadFailed'));
        return;
      }
      const stale = findStaleLines(rows, fresh.data.items, actualStocks);
      if (Object.keys(stale).length > 0) {
        setStaleLines(stale);
        toast.error(t('stockOpnameCountForm.toast.stockChanged', { count: Object.keys(stale).length }));
        return;
      }
      setConfirming(true);
    } finally {
      setBusy(null);
    }
  };

  const handlePost = async () => {
    setBusy('submit');
    try {
      const { data: posted } = await api.post<{ pendingApproval?: boolean } | undefined>('/stock-opname', {
        date,
        warehouseId,
        ...owner,
        notes: notes || null,
        items: buildSubmitLines(rows, actualStocks, reasons),
      }, { idempotencyKey });
      toast.success(posted?.pendingApproval ? tc('post.queued') : t('stockOpnameCountForm.toast.saved'));
      onSuccess();
    } catch (err: unknown) {
      const body = (err as { response?: { status?: number; data?: OpnameErrorBody } }).response?.data;
      if (body?.code === 'OPNAME_STOCK_CHANGED') {
        handleStockChanged(body);
        return;
      }
      if (body?.code === 'OPNAME_REASON_REQUIRED') void refetchLimits();
      toast.error(body?.error || t('stockOpnameCountForm.toast.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const resetCounts = () => {
    setActualStocks({});
    setReasons({});
    setStaleLines({});
    clearUnreadable();
  };

  return (
    <div className="space-y-5 pb-8">
      {/* PageHeader hides breadcrumbs below sm; keep a way back on phones. */}
      <div className="sm:hidden">{breadcrumb}</div>
      <PageHeader
        breadcrumb={breadcrumb}
        title={t('stockOpnameCountForm.title')}
        description={t('stockOpnameCountForm.description')}
      />

      {/* Header */}
      <div className="grid grid-cols-1 gap-4 rounded-lg border border-border bg-card p-4 md:grid-cols-2 lg:grid-cols-4">
        <Field label={t('stockOpnameCountForm.fields.date')} required>
          <DateInput
            value={date}
            onChange={(day) => {
              // Counts stay (the physical count does not change); marks were against the old date.
              setDate(day);
              setStaleLines({});
            }}
          />
        </Field>
        <WarehouseSelectField
          label={t('stockOpnameCountForm.fields.warehouse')}
          required
          value={warehouseId}
          onChange={(id) => {
            if (id === warehouseId) return;
            // Reset entered values when switching warehouse: they were counted in the other one.
            discardChangesThen(counted, () => {
              setWarehouseId(id);
              resetCounts();
            });
          }}
          autoDefault={!startWarehouseId}
          placeholder={t('stockOpnameCountForm.fields.warehousePlaceholder')}
        />
        <ConsignmentOwnerField
          label={tk('count.owner')}
          hint={tk('count.ownerHint')}
          value={ownerPartyId}
          onChange={(id) => {
            if (id === ownerPartyId) return;
            // The entered values are of the other owner's goods.
            discardChangesThen(counted, () => {
              setOwnerPartyId(id);
              resetCounts();
            });
          }}
        />
        <Field label={t('stockOpnameCountForm.fields.notes')}>
          <Input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('stockOpnameCountForm.fields.notesPlaceholder')} />
        </Field>
      </div>
      {!warehouseId && (
        <p role="status" className="rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm text-warning-text">
          {t('stockOpnameCountForm.pickWarehouseHint')}
        </p>
      )}

      {openDraft && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm text-warning-text">
          <p>{t('stockOpnameCountForm.openDraftHint', { number: openDraft.draftNumber })}</p>
          <Button size="sm" variant="outline" onClick={() => onDraft(openDraft.id)}>{t('stockOpnameCountForm.openDraft')}</Button>
        </div>
      )}

      {/* Items table */}
      {data && ownerPartyId && rows.length === 0 && <p role="status" className="text-sm text-muted-foreground">{tk('count.noStock')}</p>}
      {isLoading ? (
        <LoadingState label={t('stockOpnameCountForm.loading')} />
      ) : isError ? (
        <LoadError
          onRetry={() => void refetch()}
          title={t('stockOpnameCountForm.loadError.title')}
          description={t('stockOpnameCountForm.loadError.description')}
        />
      ) : (
        <OpnameCountSheet
          key={`${warehouseId}:${ownerPartyId}`}
          rows={rows}
          counts={actualStocks}
          onChange={handleActualChange}
          unreadable={unreadable}
          onUnreadable={report}
          isMarked={(itemId) => itemId in staleLines}
          note={(row) => (
            <>
              {staleLines[row.itemId] && (
                <p role="alert" className="text-xs text-warning-text">
                  {t('stockOpnameCountForm.table.stockChanged', {
                    from: qty(staleLines[row.itemId].expectedSystemStock),
                    to: qty(staleLines[row.itemId].systemStock),
                  })}
                </p>
              )}
              <OpnameLimitNote
                row={row}
                count={actualStocks[row.itemId]}
                limits={limits}
                reason={reasons[row.itemId] ?? ''}
                onReason={(reason) => setReasons((prev) => ({ ...prev, [row.itemId]: reason }))}
              />
            </>
          )}
        />
      )}

      {/* Submit */}
      {!canPost && <p className="text-sm text-muted-foreground">{t('opnameDraft.draftOnly')}</p>}
      <div className="flex flex-wrap justify-end gap-2 pt-2">
        <Button variant="outline" onClick={onBack}>
          {t('stockOpnameCountForm.actions.cancel')}
        </Button>
        <Button variant={canPost ? 'outline' : 'primary'} data-saves onClick={handleSaveDraft} loading={busy === 'draft'} disabled={busy !== null || !warehouseId || !validDate}>
          {t('opnameDraft.actions.save')}
        </Button>
        {canPost && (
          <Button onClick={handleSubmit} loading={submitting} disabled={busy !== null || !warehouseId || !validDate}>
            {submitting ? t('stockOpnameCountForm.actions.saving') : t('stockOpnameCountForm.actions.submit')}
          </Button>
        )}
      </div>
      <OpnamePostDialog open={confirming} onOpenChange={setConfirming} rows={rows} counts={actualStocks} limits={limits} waits={waits} onConfirm={handlePost} />
    </div>
  );
}
