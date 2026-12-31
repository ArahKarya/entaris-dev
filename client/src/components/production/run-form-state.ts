/** What the production run form starts with: an empty run, a run to edit, or a saved payload (draft or resubmission). */
import { todayLocal } from '@/lib/date';
import { dateAtTime, toLocalInput, type CostLine, type DowntimeLine, type LineItem, type MachineLine, type OutputLineItem } from './run-form-utils';

export interface RunFormValues {
  date: string;
  warehouseId: string;
  /** The Customer whose goods are processed; '' = a run of our own. */
  consignmentOwnerId: string;
  referenceNumber: string;
  notes: string;
  inputs: LineItem[];
  outputs: OutputLineItem[];
  costs: CostLine[];
  hppOverride: string;
  hppOverrideReason: string;
  processIds: string[];
  shift: string;
  shiftLead: string;
  manpowerCount: string;
  plannedStart: string;
  plannedEnd: string;
  breakStart: string;
  breakEnd: string;
  runMachines: MachineLine[];
  downtimes: DowntimeLine[];
  oeeOpen: boolean;
  allowNegativeStock: boolean;
  negativeStockReason: string;
}

export const BLANK_INPUT: LineItem = { itemId: '', quantity: '', sourceMovementId: '' };
export const BLANK_OUTPUT: OutputLineItem = { itemId: '', quantity: '', unitPrice: '', isByProduct: false };

/* eslint-disable @typescript-eslint/no-explicit-any -- rows of the API, read field by field */
const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
const orBlank = <T>(rows: T[], blank: T): T[] => (rows.length > 0 ? rows : [{ ...blank }]);
const dayOf = (value: string | null | undefined): string => (value ? new Date(value).toISOString().split('T')[0]! : todayLocal());
const numberText = (value: any): string => (value != null ? String(Number(value)) : '');
/** A stored price of 0 is no typed price. */
const priceText = (value: any): string => (value != null && Number(value) > 0 ? String(Number(value)) : '');

const costLine = (c: any): CostLine => ({
  standardId: c.standardId ?? '', description: c.description ?? '', costSide: c.costSide, basis: c.basis, rate: numberText(c.rate), costAccountId: c.costAccountId ?? '',
});
const machineLine = (m: any): MachineLine => ({ machineId: m.machineId ?? m.machine?.id ?? '', startAt: toLocalInput(m.startAt), endAt: toLocalInput(m.endAt) });
const downtimeLine = (d: any): DowntimeLine => ({
  machineId: d.machineId ?? d.machine?.id ?? '', category: d.category ?? 'Lain', durationMin: numberText(d.durationMin), reason: d.reason ?? '',
});

/** The create body of a draft or of a request that was sent back. */
export function runFormFromPayload(p: any): RunFormValues {
  return {
    date: dayOf(p.date),
    warehouseId: p.warehouseId ?? '',
    consignmentOwnerId: p.consignmentOwnerId ?? '',
    referenceNumber: p.referenceNumber ?? '',
    notes: p.notes ?? '',
    inputs: orBlank(list(p.inputs).map((i) => ({ itemId: i.itemId ?? '', quantity: String(Number(i.quantity ?? 0)), sourceMovementId: i.sourceMovementId ?? '' })), BLANK_INPUT),
    outputs: orBlank(list(p.outputs).map((o) => ({
      itemId: o.itemId ?? '', quantity: String(Number(o.quantity ?? 0)), unitPrice: priceText(o.unitPrice), isByProduct: !!o.isByProduct,
    })), BLANK_OUTPUT),
    costs: list(p.costs).map(costLine),
    hppOverride: numberText(p.hppOverride),
    hppOverrideReason: p.hppOverrideReason ?? '',
    processIds: list(p.processIds),
    shift: p.shift ?? '',
    shiftLead: p.shiftLead ?? '',
    manpowerCount: p.manpowerCount != null ? String(p.manpowerCount) : '',
    plannedStart: toLocalInput(p.plannedStart),
    plannedEnd: toLocalInput(p.plannedEnd),
    breakStart: toLocalInput(p.breakStart),
    breakEnd: toLocalInput(p.breakEnd),
    runMachines: list(p.runMachines).map(machineLine),
    downtimes: list(p.downtimes).map(downtimeLine),
    oeeOpen: !!(p.shift || p.plannedStart || list(p.runMachines).length > 0 || list(p.downtimes).length > 0),
    allowNegativeStock: !!p.allowNegativeStock,
    negativeStockReason: typeof p.negativeStockReason === 'string' ? p.negativeStockReason : '',
  };
}

/** A posted run to edit, as GET /inventory/production-runs(/:id) gives it; without one an empty form. */
export function runFormFromRun(run: any | null | undefined): RunFormValues {
  const rows = list(run?.items);
  const isByProduct = (o: any): boolean => !!o.isByProduct || o.lineType === 'ByProduct';
  const day = dayOf(run?.date);
  const at = (value: string | null | undefined, hour: number) => (value ? toLocalInput(value) : dateAtTime(day, hour, 0));
  const [runMachines, downtimes] = [list(run?.runMachines).map(machineLine), list(run?.downtimes).map(downtimeLine)];
  return {
    date: day,
    // All lines of a run share the warehouse.
    warehouseId: rows[0]?.warehouseId ?? rows[0]?.warehouse?.id ?? '',
    consignmentOwnerId: run?.consignmentOwnerId ?? '',
    referenceNumber: run?.referenceNumber ?? '',
    notes: run?.notes ?? '',
    inputs: orBlank(rows.filter((i) => i.lineType === 'Input').map((i) => ({
      itemId: i.itemId ?? i.item?.id ?? '', quantity: String(Number(i.quantity)), sourceMovementId: i.sourceMovementId ?? '',
    })), BLANK_INPUT),
    outputs: orBlank(rows.filter((o) => o.lineType === 'Output' || o.lineType === 'ByProduct').map((o) => ({
      itemId: o.itemId ?? o.item?.id ?? '',
      quantity: String(Number(o.quantity)),
      // By-product NRV is always typed; a main output price only when the user typed it,
      // so a back-filled HPP is refilled by the edit instead of frozen.
      unitPrice: isByProduct(o) || o.priceIsManual ? priceText(o.unitPrice) : '',
      isByProduct: isByProduct(o),
    })), BLANK_OUTPUT),
    costs: list(run?.runCosts).map(costLine),
    // hppManualOverride is also set by typed main prices; only a stored override prefills the field.
    hppOverride: run?.hppOverridden ? numberText(run.computedHpp) : '',
    hppOverrideReason: run?.hppOverrideReason ?? '',
    processIds: list(run?.runProcesses).map((rp) => rp.processId ?? rp.process?.id).filter(Boolean),
    shift: run?.shift ?? '',
    shiftLead: run?.shiftLead ?? '',
    manpowerCount: run?.manpowerCount != null ? String(run.manpowerCount) : '',
    plannedStart: at(run?.plannedStart, 8),
    plannedEnd: at(run?.plannedEnd, 17),
    breakStart: at(run?.breakStart, 12),
    breakEnd: at(run?.breakEnd, 13),
    runMachines,
    downtimes,
    oeeOpen: !!run && (runMachines.length > 0 || downtimes.length > 0 || !!(run.machineId || run.plannedStart || run.startAt) || run.oeePct != null || run.availabilityPct != null),
    allowNegativeStock: false,
    negativeStockReason: '',
  };
}
