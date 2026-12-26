import { useEffect, useState } from 'react';
import { SETTLE_MS } from '@/components/approvals/approval-utils';

/** False for a moment after `open`: a dialog button can open right under a finger that is already tapping. */
export function useSettled(open: boolean): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => {
      clearTimeout(timer);
      setSettled(false);
    };
  }, [open]);
  return settled;
}
