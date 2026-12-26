/** The odometer after a deleted reading (14.71): the server answers both values when it came from that record. */
import { toast } from 'sonner';
import { tEam } from '../eam-i18n';
import { formatNumber } from '@/lib/format';

export interface OdometerReply {
  vehicleOdometer?: { before: number; after: number } | null;
}

const READING_TIME_MS = 12_000;

export function warnOdometerChange(reply: OdometerReply | undefined): void {
  const change = reply?.vehicleOdometer;
  if (!change) return;
  const key = change.after === change.before ? 'vehicleSections.odometer.kept' : 'vehicleSections.odometer.lowered';
  toast.warning(tEam(key, { before: formatNumber(change.before), after: formatNumber(change.after) }), { duration: READING_TIME_MS });
}
