/**
 * State of an open stock count draft (PR-13.B3c): what the user typed next to what the server has, so
 * that a reload never drops a count and only the lines the user changed are sent.
 */
import { parseCount, STOCK_CHANGE_TOLERANCE } from './opnameCount';

/** One line of GET /stock-opname/drafts/:id. */
export interface OpnameDraftLine {
  itemId: string;
  code: string;
  name: string;
  unit: string;
  actualStock: number;
  /** System stock the line was counted against. */
  expectedSystemStock: number;
  /** System stock now; null once the draft is posted. */
  systemStock: number | null;
  recheckedAt: string | null;
  notes: string | null;
  /** Why the count is above the normal limit. */
  reason?: string | null;
  /** Who counted the line. */
  diubahOleh: string | null;
}

export interface OpnameDraft {
  id: string;
  draftNumber: string;
  date: string;
  status: string;
  versi: number;
  notes: string | null;
  lastError: string | null;
  postedOpnameId: string | null;
  warehouse: { id: string; code: string; name: string };
  /** The Customer whose consigned goods are counted; null = our own goods. */
  ownerParty?: { id: string; name: string } | null;
  createdBy: string | null;
  updatedBy: string | null;
  updatedAt: string;
  /** An agent sent lines of this draft. */
  lewatAira: boolean;
  /** The last approval request of this draft. */
  pengajuan?: { id: string; status: string; versi: number; notes: string | null; createdAt: string } | null;
  items: OpnameDraftLine[];
}

interface Count {
  value: string;
  /** System stock shown when the value was typed. */
  seen: number;
}
export interface CountEntry extends Count {
  /** The count the user chose to do again; it stands until a new one is typed, and is gone once that one is saved. */
  recount?: Count;
}

type Entries = Record<string, CountEntry>;
type Lines = Record<string, OpnameDraftLine>;

export interface DraftState {
  draft: OpnameDraft;
  lines: Lines;
  entries: Entries;
  /** Reasons the user typed over those of the lines. */
  reasons: Record<string, string>;
  date: string;
  notes: string;
  /** Lines of the user that somebody else changed as well. */
  conflicts: string[];
}

export const dayOf = (iso: string): string => iso.slice(0, 10);
const differs = (a: number, b: number): boolean => Math.abs(a - b) > STOCK_CHANGE_TOLERANCE;
const isBlank = (count: Count): boolean => parseCount(count.value) === null;
const awaitsRecount = (entry: CountEntry): boolean => !!entry.recount && isBlank(entry);
/** The count that stands for this line now. */
export const standingCount = (entry: CountEntry): Count => (entry.recount && isBlank(entry) ? entry.recount : entry);
const entryOf = (line: OpnameDraftLine): CountEntry => ({ value: String(line.actualStock), seen: line.expectedSystemStock });
const linesById = (draft: OpnameDraft): Lines => Object.fromEntries(draft.items.map((l) => [l.itemId, l]));

export function openDraft(draft: OpnameDraft): DraftState {
  const lines = linesById(draft);
  const entries = Object.fromEntries(draft.items.map((l) => [l.itemId, entryOf(l)]));
  return { draft, lines, entries, reasons: {}, date: dayOf(draft.date), notes: draft.notes ?? '', conflicts: [] };
}

/** Whether saving would change this line on the server. */
function isUnsaved(entry: CountEntry | undefined, line: OpnameDraftLine | undefined): boolean {
  if (!entry) return false;
  const { value, seen } = standingCount(entry);
  const actual = parseCount(value);
  if (!line) return actual !== null;
  if (actual === null) return true;
  return differs(actual, line.actualStock) || differs(seen, line.expectedSystemStock);
}

const sameLine = (a: OpnameDraftLine | undefined, b: OpnameDraftLine | undefined): boolean =>
  (a && b ? !differs(a.actualStock, b.actualStock) && !differs(a.expectedSystemStock, b.expectedSystemStock) : a === b);

/**
 * An entry kept over a new version of the draft. Its old count goes once the server has the new one, or
 * another count in place of the old one: clearing the cell must not bring it back. An old count that
 * was never saved stays while others change the line.
 */
function keptEntry(entry: CountEntry, before: OpnameDraftLine | undefined, now: OpnameDraftLine | undefined, byOthers: boolean): CountEntry {
  const { recount, ...count } = entry;
  if (!recount) return entry;
  const saved = !awaitsRecount(entry) && !isUnsaved(count, now);
  const replaced = !sameLine(before, now) && isUnsaved(recount, now) && (!byOthers || !isUnsaved(recount, before));
  return saved || replaced ? count : entry;
}

/** The draft as the server has it now, with what the user has not saved yet on top. `byOthers`: somebody else changed it. */
export function mergeDraft(state: DraftState, next: OpnameDraft, byOthers: boolean): DraftState {
  const lines = linesById(next);
  const entries: Entries = {};
  const conflicts: string[] = [];
  for (const id of new Set([...Object.keys(state.entries), ...Object.keys(lines)])) {
    const [entry, before, now] = [state.entries[id], state.lines[id], lines[id]];
    if (isUnsaved(entry, before) || (entry && awaitsRecount(entry) && now && sameLine(before, now))) {
      entries[id] = keptEntry(entry, before, now, byOthers);
      if (!sameLine(before, now) && isUnsaved(entry, now) && (byOthers || state.conflicts.includes(id))) conflicts.push(id);
    } else if (now) entries[id] = entryOf(now);
  }
  return {
    draft: next, lines, entries, conflicts,
    reasons: Object.fromEntries(Object.entries(state.reasons).filter(([id, reason]) => entries[id] && reason.trim() !== (lines[id]?.reason ?? ''))),
    date: state.date === dayOf(state.draft.date) ? dayOf(next.date) : state.date,
    notes: state.notes === (state.draft.notes ?? '') ? next.notes ?? '' : state.notes,
  };
}

export const reasonOf = (state: Pick<DraftState, 'reasons' | 'lines'>, itemId: string): string => state.reasons[itemId] ?? state.lines[itemId]?.reason ?? '';

export const typeReason = (state: DraftState, itemId: string, reason: string): DraftState => ({ ...state, reasons: { ...state.reasons, [itemId]: reason } });

/** Typing a count: it is compared from now on with the system stock on the screen. */
export function typeCount(state: DraftState, itemId: string, value: string, systemStock: number): DraftState {
  const entry = { value, seen: systemStock, recount: state.entries[itemId]?.recount };
  return { ...state, entries: { ...state.entries, [itemId]: entry }, conflicts: state.conflicts.filter((id) => id !== itemId) };
}

/** "Hitung ulang": the old count leaves the cell but not the draft. */
export function askRecount(state: DraftState, itemId: string): DraftState {
  const recount = standingCount(state.entries[itemId]);
  return { ...state, entries: { ...state.entries, [itemId]: { value: '', seen: recount.seen, recount } } };
}

/** "Hitungan tetap benar" for a count that is not on the server yet: only the stock it is compared with changes. */
export function keepUnsavedCount(state: DraftState, itemId: string, systemStock: number): DraftState | null {
  const entry = state.entries[itemId];
  if (!isUnsaved(entry, state.lines[itemId])) return null;
  return { ...state, entries: { ...state.entries, [itemId]: { value: standingCount(entry).value, seen: systemStock } } };
}

/** The stock moved since this line was counted, and the user has not said yet whether the count still holds. */
export function needsChoice(entry: CountEntry | undefined, systemStock: number): boolean {
  return !!entry && (awaitsRecount(entry) || (!isBlank(entry) && differs(entry.seen, systemStock)));
}

export interface DraftPatch {
  versi: number;
  date?: string;
  notes?: string | null;
  items?: { itemId: string; actualStock: number; expectedSystemStock: number; reason?: string | null }[];
  hapusItemIds?: string[];
}

/** Body of PATCH /stock-opname/drafts/:id with only what the user changed; null when that is nothing. */
export function draftPatch(state: DraftState): DraftPatch | null {
  const { draft, lines, entries, date, notes } = state;
  const unsaved = Object.entries(entries).filter(([id, entry]) => isUnsaved(entry, lines[id]));
  const newReason = (id: string) => (reasonOf(state, id).trim() === (lines[id]?.reason ?? '') ? {} : { reason: reasonOf(state, id).trim() || null });
  const changed = Object.entries(entries).filter(([id, entry]) => isUnsaved(entry, lines[id]) || 'reason' in newReason(id));
  const items = changed.flatMap(([itemId, entry]) => {
    const { value, seen } = standingCount(entry);
    const actualStock = parseCount(value);
    return actualStock === null ? [] : [{ itemId, actualStock, expectedSystemStock: seen, ...newReason(itemId) }];
  });
  const removed = unsaved.filter(([, entry]) => isBlank(standingCount(entry))).map(([id]) => id);
  const patch = {
    ...(date !== dayOf(draft.date) && { date }),
    ...(notes !== (draft.notes ?? '') && { notes: notes || null }),
    ...(items.length > 0 && { items }),
    ...(removed.length > 0 && { hapusItemIds: removed }),
  };
  return Object.keys(patch).length > 0 ? { versi: draft.versi, ...patch } : null;
}
