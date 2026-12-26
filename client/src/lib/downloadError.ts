import { toast } from 'sonner';
import i18n from '@/i18n';
import { isChunkLoadError } from '@/app/lazyUtils';

const RELOAD_TOAST_MS = 15_000;

/**
 * Toast for a file that could not be made. When a part of the app itself could not be loaded, which happens in
 * a tab that was open before a release, a new try fails too: it offers a reload. Never reloads on its own, a form may be open.
 */
export function toastDownloadError(error: unknown, message: string): void {
  if (!isChunkLoadError(error)) {
    toast.error(message);
    return;
  }
  toast.error(i18n.t('appPartFailed', { ns: 'common' }), {
    id: 'app-part-failed',
    duration: RELOAD_TOAST_MS,
    action: { label: i18n.t('actions.refresh', { ns: 'common' }), onClick: () => window.location.reload() },
  });
}
