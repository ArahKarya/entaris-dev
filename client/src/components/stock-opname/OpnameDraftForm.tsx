/**
 * A saved stock count draft, continued in the count sheet (PR-13.B3c, /stock-opname?tab=drafts&draft=<id>).
 * A line whose system stock moved since it was counted shows both figures and waits for one of two
 * choices; until then the draft cannot be posted. Other people and agents may change the same draft:
 * their lines come in on the next save or posting, and what the user typed stays.
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { useUnreadableRows } from '@/hooks/useUnreadableRows';
import api from '@/lib/api';
import { useUnsavedChanges } from '@/lib/unsavedChanges';
import { formatDate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DateInput, Field, LoadError, LoadingState, PageHeader, StatusBadge } from '@/components/shared';
import { OpnameCountSheet } from './OpnameCountSheet';
import { OpnameLimitNote } from './OpnameLimitNote';
import { missingReasons } from './opnameLimit';
import { OpnamePostDialog } from './OpnamePostDialog';
import { OpnameRequestNotice } from './OpnameRequestNotice';
import { useOpnameLimits } from './useOpnameLimits';
import { ViaAiraLabel } from './ViaAiraLabel';
import { qty, unreadableItems, type SystemStockRow } from './opnameCount';
import {
  askRecount, draftPatch, dayOf, keepUnsavedCount, mergeDraft, needsChoice, openDraft, reasonOf, standingCount, typeCount, typeReason, type DraftState, type OpnameDraft,
} from './opnameDraftCount';

const DRAFTS = '/stock-opname/drafts';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface Props {
  id: string;
  breadcrumb: React.ReactNode;
  canEdit: boolean;
  canPost: boolean;
  /** A posted count waits for approval (no approval.bypass). */
  waits?: boolean;
  canViewCounts: boolean;
  onBack: () => void;
  /** Lists outside this form are out of date. */
  onChanged: () => void;
  onPosted: (opnameId: string) => void;
}

const fetchDraft = async (id: string): Promise<OpnameDraft> => (await api.get<OpnameDraft>(`${DRAFTS}/${id}`)).data;

export function OpnameDraftForm(props: Props) {
  const { t } = useTranslation('inventory');
  // Read once per visit: later reads go through mergeDraft, so they never replace what the user typed.
  const { data, isError, refetch } = useQuery({
    queryKey: ['stock-opname-draft', props.id], queryFn: () => fetchDraft(props.id), staleTime: Infinity, gcTime: 0,
  });
  if (data) return <DraftSheet key={data.id} {...props} initial={data} />;
  return (
    <div className="space-y-5 pb-8">
      {props.breadcrumb}
      {isError ? (
        <LoadError
          onRetry={() => void refetch()}
          title={t('opnameDraft.loadError.title')}
          description={t('opnameDraft.loadError.description')}
        />
      ) : <LoadingState label={t('opnameDraft.loading')} />}
    </div>
  );
}

type Busy = 'save' | 'post' | 'recheck' | null;
interface Failure { response?: { data?: { error?: string; code?: string } } }

function DraftSheet({ id, initial, breadcrumb, canEdit, canPost, waits = false, canViewCounts, onBack, onChanged, onPosted }: Props & { initial: OpnameDraft }) {
  const { t } = useTranslation('inventory');
  const { t: tc } = useTranslation('stockCount');
  const { t: tk } = useTranslation('consignment');
  const [state, setState] = useState<DraftState>(() => openDraft(initial));
  const [busy, setBusy] = useState<Busy>(null);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const { unreadable, report } = useUnreadableRows();
  const { draft, lines, entries, date, notes, conflicts } = state;
  const editable = draft.status === 'Draft' && canEdit;
  const validDate = ISO_DATE.test(date);
  useUnsavedChanges(editable && (draftPatch(state) !== null || Object.keys(unreadable).length > 0), { inQuery: true });

  const ownerPartyId = draft.ownerParty?.id ?? '';
  const stockQuery = useQuery({
    queryKey: ['stock-opname-system-stock', draft.warehouse.id, date, ownerPartyId],
    queryFn: async () => (await api.get<{ items: SystemStockRow[] }>('/stock-opname/system-stock', { params: { warehouseId: draft.warehouse.id, date, ...(ownerPartyId && { ownerPartyId }) } })).data,
    enabled: editable && validDate,
    refetchOnMount: 'always',
  });
  const stock = stockQuery.data;
  const { limits, refetch: refetchLimits } = useOpnameLimits(draft.warehouse.id, date, editable && validDate, ownerPartyId !== '');
  // This version already waits: posting it again is refused until something changes.
  const alreadyWaits = draft.pengajuan?.status === 'Pending' && draft.pengajuan.versi === draft.versi && draftPatch(state) === null;

  /** The items of the warehouse, and lines of the draft that are no longer among them. */
  const rows = useMemo<SystemStockRow[]>(() => {
    const listed = editable ? stock?.items ?? [] : [];
    const known = new Set(listed.map((r) => r.itemId));
    const others = Object.values(lines).filter((l) => !known.has(l.itemId)).map((l) => ({ ...l, systemStock: l.systemStock ?? l.expectedSystemStock }));
    return [...listed, ...others];
  }, [editable, stock, lines]);
  const stockOf = useMemo(() => new Map(rows.map((r) => [r.itemId, r.systemStock])), [rows]);

  const counts = useMemo(() => Object.fromEntries(
    editable ? Object.entries(entries).map(([itemId, e]) => [itemId, e.value]) : Object.values(lines).map((l) => [l.itemId, String(l.actualStock)]),
  ), [editable, entries, lines]);

  const undecided = useMemo(
    () => new Set(editable ? rows.filter((r) => needsChoice(entries[r.itemId], r.systemStock)).map((r) => r.itemId) : []),
    [editable, rows, entries],
  );
  // The saved line decides too, so a row does not leave the screen while its new count is being typed.
  const attention = useMemo(() => new Set([
    ...undecided, ...conflicts,
    ...rows.filter((r) => lines[r.itemId] && needsChoice({ value: '0', seen: lines[r.itemId].expectedSystemStock }, r.systemStock)).map((r) => r.itemId),
  ]), [undecided, conflicts, rows, lines]);

  const reload = async (versiOfMine: number | null) => {
    const next = await fetchDraft(id);
    setState((prev) => mergeDraft(prev, next, next.versi !== versiOfMine));
    onChanged();
  };

  /** Shows why the server refused, and what it has now. */
  const refused = async (err: unknown, fallback: string) => {
    const body = (err as Failure).response?.data;
    toast.error(body?.code === 'OPNAME_DRAFT_CHANGED' ? t('opnameDraft.toast.changed') : body?.error || fallback);
    if (body?.code === 'OPNAME_REASON_REQUIRED') void refetchLimits();
    if (!body?.code?.startsWith('OPNAME_DRAFT_')) return;
    await Promise.all([reload(null), stockQuery.refetch()]).catch(() => toast.error(t('opnameDraft.toast.reloadFailed')));
  };

  /** Says which counts cannot be read; true when there are any. */
  const hasUnreadable = (): boolean => {
    const names = unreadableItems(rows, unreadable);
    if (names) toast.error(t('stockOpnameCountForm.toast.unreadable', { names }));
    return names !== null;
  };

  /** Saves what changed; the version that holds it, or null when it was refused. */
  const save = async (): Promise<number | null> => {
    if (hasUnreadable()) return null;
    const patch = draftPatch(state);
    if (!patch) return draft.versi;
    try {
      const { data } = await api.patch<{ versi: number }>(`${DRAFTS}/${id}`, patch);
      // Saved whether or not the reload works; the next save then finds out.
      await reload(data.versi).catch(() => toast.error(t('opnameDraft.toast.reloadFailed')));
      return data.versi;
    } catch (err) {
      await refused(err, t('opnameDraft.toast.saveFailed'));
      return null;
    }
  };

  const run = async (what: Busy, action: () => Promise<void>) => {
    setBusy(what);
    try {
      await action();
    } finally {
      setBusy(null);
    }
  };

  const handleSave = () => run('save', async () => {
    if ((await save()) !== null) toast.success(t('opnameDraft.toast.saved'));
  });

  /** Asks before posting, once every line is decided and readable. */
  const askPost = () => {
    if (undecided.size > 0) {
      setOnlyChanged(true);
      toast.error(t('opnameDraft.toast.undecided', { count: undecided.size }));
      return;
    }
    if (hasUnreadable()) return;
    if (Object.values(entries).every((e) => e.value.trim() === '')) {
      toast.error(t('stockOpnameCountForm.toast.noItems'));
      return;
    }
    const missing = missingReasons(rows, counts, limits, (itemId) => reasonOf(state, itemId));
    if (missing.length > 0) {
      const names = missing.map((r) => r.name).join(', ');
      toast.error(ownerPartyId ? tk('count.reasonMissing', { names }) : tc('post.reasonMissing', { names }));
      return;
    }
    setConfirming(true);
  };

  const handlePost = () => run('post', async () => {
    const versi = await save();
    if (versi === null) return;
    try {
      const { data } = await api.post<{ id: string; pendingApproval?: boolean }>(`${DRAFTS}/${id}/post`, { versi });
      if (data.pendingApproval) {
        toast.success(tc('post.queued'));
        await reload(versi).catch(() => toast.error(t('opnameDraft.toast.reloadFailed')));
        return;
      }
      toast.success(t('stockOpnameCountForm.toast.saved'));
      onPosted(data.id);
    } catch (err) {
      await refused(err, t('opnameDraft.toast.postFailed'));
    }
  });

  /** "Hitungan tetap benar": the server keeps the name of who counted the line. */
  const handleKeep = (itemId: string) => run('recheck', async () => {
    const systemStock = stockOf.get(itemId)!;
    const unsaved = keepUnsavedCount(state, itemId, systemStock);
    if (unsaved) {
      setState(unsaved);
      return;
    }
    // The server compares with the stock of the saved date.
    const versi = date === dayOf(draft.date) ? draft.versi : await save();
    if (versi === null) return;
    try {
      const { data } = await api.post<{ versi: number }>(`${DRAFTS}/${id}/recheck`, { versi, items: [{ itemId, systemStock }] });
      setState((prev) => ({ ...prev, entries: { ...prev.entries, [itemId]: { value: String(lines[itemId].actualStock), seen: systemStock } } }));
      await reload(data.versi).catch(() => toast.error(t('opnameDraft.toast.reloadFailed')));
    } catch (err) {
      await refused(err, t('opnameDraft.toast.saveFailed'));
    }
  });

  const note = (row: SystemStockRow) => {
    const { itemId, name, systemStock } = row;
    const [line, entry] = [lines[itemId], entries[itemId]];
    return (
      <>
        {line?.diubahOleh && <p className="text-xs text-muted-foreground">{t('opnameDraft.countedBy', { name: line.diubahOleh })}</p>}
        {line?.recheckedAt && <p className="text-xs text-muted-foreground">{t('opnameDraft.confirmedAt', { date: formatDate(line.recheckedAt) })}</p>}
        {line?.notes && <p className="text-xs text-muted-foreground">{t('opnameDraft.lineNotes', { text: line.notes })}</p>}
        {conflicts.includes(itemId) && (
          <p role="alert" className="text-xs text-warning-text">
            {line ? t('opnameDraft.conflict', { name: line.diubahOleh ?? '—', value: qty(line.actualStock) }) : t('opnameDraft.conflictRemoved')}
          </p>
        )}
        {undecided.has(itemId) && (
          <div className="mt-1 space-y-1.5">
            <p className="text-xs text-warning-text">
              {t('opnameDraft.moved', { value: qty(Number(standingCount(entry).value)), from: qty(standingCount(entry).seen), to: qty(systemStock) })}
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="outline" disabled={busy !== null} aria-label={t('opnameDraft.actions.keepAria', { name })} onClick={() => void handleKeep(itemId)}>
                {t('opnameDraft.actions.keep')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                aria-label={t('opnameDraft.actions.recountAria', { name })}
                onClick={(e) => {
                  setState((prev) => askRecount(prev, itemId));
                  e.currentTarget.closest('tr')?.querySelector('input')?.focus();
                }}
              >
                {t('opnameDraft.actions.recount')}
              </Button>
            </div>
          </div>
        )}
        <OpnameLimitNote
          row={row}
          count={counts[itemId]}
          limits={limits}
          reason={reasonOf(state, itemId)}
          onReason={(reason) => setState((prev) => typeReason(prev, itemId, reason))}
          readOnly={!editable}
        />
      </>
    );
  };

  return (
    <div className="space-y-5 pb-8">
      {/* PageHeader hides breadcrumbs below sm; keep a way back on phones. */}
      <div className="sm:hidden">{breadcrumb}</div>
      <PageHeader breadcrumb={breadcrumb} title={t('opnameDraft.title', { number: draft.draftNumber })} description={t('opnameDraft.description')} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <StatusBadge status={draft.status} docType="stock_opname_draft" />
        <span>{t('opnameDraft.version', { versi: draft.versi })}</span>
        <span>{t('opnameDraft.createdBy', { name: draft.createdBy ?? '—' })}</span>
        {draft.lewatAira && <ViaAiraLabel />}
      </div>

      {draft.status === 'Posted' && draft.postedOpnameId && (
        <p className="rounded-lg border border-border bg-muted/50 p-3 text-sm">
          {t('opnameDraft.posted')}{' '}
          {canViewCounts && <Link className="font-medium underline underline-offset-4" to={`/stock-opname?opname=${draft.postedOpnameId}`}>{t('opnameDraft.openPosted')}</Link>}
        </p>
      )}
      <OpnameRequestNotice draft={draft} />
      {draft.status === 'Discarded' && <p className="rounded-lg border border-border bg-muted/50 p-3 text-sm">{t('opnameDraft.discarded')}</p>}
      {editable && draft.lastError && (
        <p className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm text-warning-text">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{t('opnameDraft.lastError', { reason: draft.lastError })}</span>
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 rounded-lg border border-border bg-card p-4 md:grid-cols-2 lg:grid-cols-4">
        <Field label={t('stockOpnameCountForm.fields.date')} required>
          <DateInput value={date} disabled={!editable} onChange={(day) => setState((prev) => ({ ...prev, date: day }))} />
        </Field>
        {/* A draft belongs to one warehouse and one owner. */}
        <Field label={t('stockOpnameCountForm.fields.warehouse')}>
          <Input value={draft.warehouse.name} disabled readOnly />
        </Field>
        <Field label={tk('count.owner')}>
          <Input value={draft.ownerParty?.name ?? tk('owner.none')} disabled readOnly />
        </Field>
        <Field label={t('stockOpnameCountForm.fields.notes')}>
          <Input value={notes} disabled={!editable} maxLength={1000} onChange={(e) => setState((prev) => ({ ...prev, notes: e.target.value }))} />
        </Field>
      </div>

      {attention.size > 0 && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm text-warning-text">
          <p>{undecided.size > 0 ? t('opnameDraft.undecided', { count: undecided.size }) : t(conflicts.length > 0 ? 'opnameDraft.someConflicts' : 'opnameDraft.allDecided')}</p>
          <Button size="sm" variant="outline" aria-pressed={onlyChanged} onClick={() => setOnlyChanged((v) => !v)}>
            {t(onlyChanged ? 'opnameDraft.actions.showAll' : 'opnameDraft.actions.showChanged')}
          </Button>
        </div>
      )}

      {editable && stockQuery.isError ? (
        <LoadError
          onRetry={() => void stockQuery.refetch()}
          title={t('stockOpnameCountForm.loadError.title')}
          description={t('stockOpnameCountForm.loadError.description')}
        />
      ) : editable && validDate && !stock ? (
        <LoadingState label={t('stockOpnameCountForm.loading')} />
      ) : (
        <OpnameCountSheet
          rows={rows}
          counts={counts}
          onChange={(itemId, value) => setState((prev) => typeCount(prev, itemId, value, stockOf.get(itemId)!))}
          unreadable={unreadable}
          onUnreadable={report}
          isMarked={(itemId) => undecided.has(itemId) || conflicts.includes(itemId)}
          note={note}
          readOnly={!editable}
          only={onlyChanged && attention.size > 0 ? attention : null}
        />
      )}

      {editable && !canPost && <p className="text-sm text-muted-foreground">{t('opnameDraft.draftOnly')}</p>}
      <div className="flex flex-wrap justify-end gap-2 pt-2">
        <Button variant="outline" onClick={onBack}>{t('opnameDraft.actions.back')}</Button>
        {editable && (
          <>
            <Button variant="outline" data-saves onClick={() => void handleSave()} loading={busy === 'save'} disabled={busy !== null || !validDate || !stock}>
              {t('opnameDraft.actions.save')}
            </Button>
            {canPost && (
              <Button onClick={askPost} loading={busy === 'post'} disabled={busy !== null || alreadyWaits || !validDate || !stock}>
                {t('opnameDraft.actions.post')}
              </Button>
            )}
          </>
        )}
      </div>
      <OpnamePostDialog open={confirming} onOpenChange={setConfirming} rows={rows} counts={counts} limits={limits} waits={waits} onConfirm={handlePost} />
    </div>
  );
}
