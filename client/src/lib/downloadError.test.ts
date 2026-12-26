import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { toastDownloadError } from './downloadError';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

const GONE = new TypeError('Failed to fetch dynamically imported module: https://erp.test/assets/react-pdf-Ab12.js');
const sources = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../pdf-server/**'], { query: '?raw', import: 'default', eager: true });

beforeEach(() => toastError.mockReset());

describe('toastDownloadError', () => {
  it('shows the message of the caller for an ordinary failure', () => {
    toastDownloadError(new Error('x'), 'PDF gagal dibuat.');
    expect(toastError.mock.calls).toEqual([['PDF gagal dibuat.']]);
  });

  it('offers a reload, in both languages, when a part of the app is gone after a release', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    toastDownloadError(GONE, 'PDF gagal dibuat.');
    const [text, options] = toastError.mock.calls[0];
    expect(text).toMatch(/baru saja diperbarui.*Muat ulang/);
    expect(options.action.label).toBe('Muat ulang');
    expect(reload).not.toHaveBeenCalled();
    options.action.onClick();
    expect(reload).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    expect(i18n.getResource('en', 'common', 'appPartFailed') ?? (await import('@/locales/en/common.json')).default.appPartFailed).toMatch(/just updated.*Reload/);
  });

  it('is used wherever a PDF is made', () => {
    const makers = Object.entries(sources).filter(([file, text]) => file !== './pdf/renderPdf.ts' && /renderPdfBlob\(|import\('@react-pdf\/renderer'\)/.test(text));
    expect(makers.length).toBeGreaterThan(7);
    expect(makers.filter(([, text]) => !text.includes('toastDownloadError(')).map(([file]) => file)).toEqual([]);
  });
});
