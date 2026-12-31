// What an edit of a posted production run changes besides its lines: notes, reference, shift, machines,
// stops, processes and costs (UI/UX 44). Stored as text next to the snapshot of the run when the edit is
// sent in, so the approver reads them side by side and later changes of a master name do not move them.

import type { Prisma } from '@prisma/client';
import { businessDayOf, businessMinuteOfDay } from '../utils/businessDate';
import type { Language } from '../utils/language';
import type { ComparisonRow } from './approvalEditRequests';
import { detailInWords } from './comparisonWords';

const LABELS = {
  consignmentOwner: 'Jasa maklon untuk Customer', warehouse: 'Gudang', notes: 'Catatan', referenceNumber: 'Nomor referensi', shift: 'Shift', shiftLead: 'Kepala shift', manpower: 'Jumlah tenaga kerja',
  window: 'Jam kerja shift', break: 'Istirahat', machines: 'Mesin', downtimes: 'Downtime', processes: 'Proses', costs: 'Biaya konversi', hppOverride: 'HPP manual (per kg)',
} as const;
type DetailKey = keyof typeof LABELS;
type Details = Record<DetailKey, string | null>;
/** `after` leaves out what a later version of this list added. */
export interface EditDetails { before: Partial<Details>; after: Partial<Details> }

/** Fields of the run read for the comparison, besides those of buildProductionBefore. */
export const RUN_DETAIL_SELECT = {
  consignmentOwnerId: true,
  notes: true, referenceNumber: true, shift: true, shiftLead: true, manpowerCount: true, plannedStart: true, plannedEnd: true, breakStart: true, breakEnd: true,
  runMachines: { select: { machineId: true, startAt: true, endAt: true }, orderBy: { createdAt: 'asc' } },
  downtimes: { select: { machineId: true, category: true, reason: true, durationMin: true }, orderBy: { createdAt: 'asc' } },
  runProcesses: { select: { processId: true } },
} satisfies Prisma.ProductionRunSelect;

interface CostLine { description?: string | null; costSide?: string | null; basis: string; rate: unknown }
/** Shared by a stored run and by the body of an edit; anything may be missing. */
export interface DetailSource {
  warehouseId?: string | null;
  consignmentOwnerId?: string | null;
  notes?: unknown; referenceNumber?: unknown; shift?: unknown; shiftLead?: unknown; manpowerCount?: unknown;
  plannedStart?: unknown; plannedEnd?: unknown; breakStart?: unknown; breakEnd?: unknown;
  runMachines?: { machineId?: string | null; startAt?: unknown; endAt?: unknown }[] | null;
  downtimes?: { machineId?: string | null; category?: unknown; reason?: unknown; durationMin?: unknown }[] | null;
  processIds?: string[] | null;
  costs?: readonly CostLine[] | null;
  hppOverride?: unknown;
}

const text = (value: unknown): string | null => (value == null || String(value).trim() === '' ? null : String(value).trim());
const amount = (value: unknown): string => Number(value ?? 0).toLocaleString('id-ID', { maximumFractionDigits: 4 });

function moment(value: unknown): string | null {
  const at = value ? new Date(value as string | Date) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  const minute = businessMinuteOfDay(at);
  const [year, month, day] = businessDayOf(at).split('-');
  return `${day}/${month}/${year} ${String(Math.floor(minute / 60)).padStart(2, '0')}.${String(minute % 60).padStart(2, '0')}`;
}
const span = (from: unknown, to: unknown): string | null => {
  const [start, end] = [moment(from), moment(to)];
  return start || end ? `${start ?? '…'} – ${end ?? '…'}` : null;
};
const list = (parts: string[]): string | null => parts.join('; ') || null;

function detailsOf(source: DetailSource, nameOf: (id: string) => string): Details {
  return {
    consignmentOwner: source.consignmentOwnerId ? nameOf(source.consignmentOwnerId) : null,
    warehouse: source.warehouseId ? nameOf(source.warehouseId) : null,
    notes: text(source.notes), referenceNumber: text(source.referenceNumber), shift: text(source.shift), shiftLead: text(source.shiftLead), manpower: text(source.manpowerCount),
    window: span(source.plannedStart, source.plannedEnd),
    break: span(source.breakStart, source.breakEnd),
    machines: list((source.runMachines ?? []).map((m) => {
      const at = span(m.startAt, m.endAt);
      return `${m.machineId ? nameOf(m.machineId) : '-'}${at ? ` (${at})` : ''}`;
    })),
    downtimes: list((source.downtimes ?? []).map((d) =>
      [`${text(d.category) ?? '-'} ${amount(d.durationMin)} menit`, d.machineId && nameOf(d.machineId), text(d.reason)].filter(Boolean).join(', '))),
    // A set: the order it was ticked in is no change.
    processes: list([...new Set(source.processIds ?? [])].map(nameOf).sort((a, b) => a.localeCompare(b))),
    costs: list((source.costs ?? []).map((c) => `${text(c.description) ?? '-'}: ${amount(c.rate)} (${c.basis}, ${c.costSide ?? '-'})`)),
    hppOverride: source.hppOverride == null ? null : amount(source.hppOverride),
  };
}

type Db = Pick<Prisma.TransactionClient, 'machine' | 'productionProcess' | 'warehouse' | 'party'>;

/** Both sides as text, with the names of the masters as they are now. */
export async function readEditDetails(db: Db, before: DetailSource, after: DetailSource): Promise<EditDetails> {
  const both = [before, after];
  const ids = (pick: (s: DetailSource) => (string | null | undefined)[]) => [...new Set(both.flatMap(pick).filter((id): id is string => !!id))];
  const read = <T>(wanted: string[], find: (where: { id: { in: string[] } }) => Promise<T[]>): Promise<T[]> => (wanted.length ? find({ id: { in: wanted } }) : Promise.resolve([]));
  const [machines, processes, warehouses, owners] = await Promise.all([
    read(ids((s) => [...(s.runMachines ?? []), ...(s.downtimes ?? [])].map((m) => m.machineId)), (where) => db.machine.findMany({ where, select: { id: true, code: true, name: true } })),
    read(ids((s) => s.processIds ?? []), (where) => db.productionProcess.findMany({ where, select: { id: true, name: true } })),
    read(ids((s) => [s.warehouseId]), (where) => db.warehouse.findMany({ where, select: { id: true, name: true } })),
    read(ids((s) => [s.consignmentOwnerId]), (where) => db.party.findMany({ where, select: { id: true, name: true } })),
  ]);
  const names = new Map([...machines.map((m) => [m.id, `${m.code} ${m.name}`] as const), ...processes.map((p) => [p.id, p.name] as const), ...[...warehouses, ...owners].map((n) => [n.id, n.name] as const)]);
  const nameOf = (id: string) => names.get(id) ?? `#${id.slice(0, 8)}`;
  return { before: detailsOf(before, nameOf), after: detailsOf(after, nameOf) };
}

/** Only what one of both sides has; none for a request from before these were kept. */
export function detailRows(details: EditDetails | undefined, lang: Language | null = null): ComparisonRow[] {
  if (!details) return [];
  return (Object.keys(LABELS) as DetailKey[]).flatMap((key) => {
    const [before, after] = [details.before[key] ?? null, details.after[key] ?? null];
    if (before === null && after === null) return [];
    return [{ key, label: LABELS[key], before: detailInWords(key, before, lang), after: detailInWords(key, after, lang), kind: 'text' as const, changed: before !== after }];
  });
}
