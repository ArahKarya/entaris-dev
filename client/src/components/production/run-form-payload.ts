/** The machine and shift part of the body a production run form sends; all of it is optional. */
import type { DowntimeLine, MachineLine } from './run-form-utils';

interface OeeFields {
  plannedStart: string; plannedEnd: string; breakStart: string; breakEnd: string;
  shift: string; shiftLead: string; manpowerCount: string;
  /** The filled lines only. */
  runMachines: MachineLine[]; downtimes: DowntimeLine[];
}

const instant = (local: string): string | null => (local ? new Date(local).toISOString() : null);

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
