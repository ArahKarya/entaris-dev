/** Parts of the body a production run form sends: its outputs, and the machines and shift, all of which is optional. */
import type { DowntimeLine, MachineLine, OutputLineItem } from './run-form-utils';

interface OeeFields {
  plannedStart: string; plannedEnd: string; breakStart: string; breakEnd: string;
  shift: string; shiftLead: string; manpowerCount: string;
  /** The filled lines only. */
  runMachines: MachineLine[]; downtimes: DowntimeLine[];
}

const instant = (local: string): string | null => (local ? new Date(local).toISOString() : null);

/** Nobody types the value of a by-product of a Customer's goods: it is Rp 0. */
export const outputPayload = (o: OutputLineItem, consigned: boolean) => ({
  itemId: o.itemId,
  quantity: parseFloat(o.quantity),
  unitPrice: o.unitPrice ? parseFloat(o.unitPrice) : consigned && o.isByProduct ? 0 : null,
  isByProduct: o.isByProduct,
});

/** OEE quality is derived server-side from the input/output lines. */
export const oeePayload = (f: OeeFields) => ({
  plannedStart: instant(f.plannedStart),
  plannedEnd: instant(f.plannedEnd),
  breakStart: instant(f.breakStart),
  breakEnd: instant(f.breakEnd),
  shift: f.shift || null,
  shiftLead: f.shiftLead.trim() || null,
  manpowerCount: f.manpowerCount.trim() ? parseInt(f.manpowerCount, 10) : null,
  runMachines: f.runMachines.map((m) => ({ machineId: m.machineId, startAt: instant(m.startAt), endAt: instant(m.endAt) })),
  downtimes: f.downtimes.map((d) => ({ machineId: d.machineId || null, category: d.category, durationMin: parseFloat(d.durationMin), reason: d.reason.trim() || null })),
});
