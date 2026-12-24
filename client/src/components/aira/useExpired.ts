import { useEffect, useState } from 'react';

// setTimeout menyimpan jeda sebagai int32: kartu yang kedaluwarsa lebih jauh diperiksa lagi nanti.
const MAX_WAIT_MS = 2 ** 31 - 1;

/** true begitu `expiresAt` lewat, tanpa menunggu render lain (kartu terbuka di layar lalu ditinggal). */
export function useExpired(expiresAt: string, settled: boolean): boolean {
  const deadline = new Date(expiresAt).getTime();
  const [mountedAt] = useState(() => Date.now());
  const [passed, setPassed] = useState<number | null>(null);
  const [recheck, setRecheck] = useState(0);
  useEffect(() => {
    if (settled || passed === deadline) return undefined;
    const wait = Math.max(0, deadline - Date.now());
    const id = setTimeout(() => {
      if (Date.now() >= deadline) setPassed(deadline);
      else setRecheck((n) => n + 1); // jeda dipotong MAX_WAIT_MS: tunggu lagi
    }, Math.min(wait + 50, MAX_WAIT_MS));
    return () => clearTimeout(id);
  }, [deadline, settled, passed, recheck]);
  return deadline <= mountedAt || passed === deadline;
}
