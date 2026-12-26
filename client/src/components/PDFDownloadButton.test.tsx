import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Document } from '@react-pdf/renderer';
import PDFDownloadButton from './PDFDownloadButton';

const { toBlob, toastError } = vi.hoisted(() => ({ toBlob: vi.fn(), toastError: vi.fn() }));
vi.mock('@react-pdf/renderer', () => ({ Document: () => null, pdf: () => ({ toBlob }) }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

describe('PDFDownloadButton', () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  beforeEach(() => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
    toBlob.mockReset();
    toastError.mockReset();
    click.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.mocked(console.error).mockRestore());

  it('makes the document only when pressed, then downloads it', async () => {
    toBlob.mockResolvedValue(new Blob(['pdf']));
    const build = vi.fn(() => <Document />);
    const onDownloaded = vi.fn();
    render(<PDFDownloadButton build={build} fileName="SJ-001.pdf" label="Cetak PDF" busyLabel="Membuat…" onDownloaded={onDownloaded} />);
    expect(build).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cetak PDF' }));
    expect(screen.getByRole('button', { name: 'Membuat…' })).toBeDisabled();
    await waitFor(() => expect(onDownloaded).toHaveBeenCalledTimes(1));
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('SJ-001.pdf');
    expect(await screen.findByRole('button', { name: 'Cetak PDF' })).toBeEnabled();
  });

  it('offers a reload when the PDF part of the app is gone after a release', async () => {
    const gone = new TypeError('Failed to fetch dynamically imported module: /assets/InvoicePDF-Ab12.js');
    render(<PDFDownloadButton build={() => Promise.reject(gone)} fileName="x.pdf" />);
    fireEvent.click(screen.getByRole('button', { name: 'Unduh PDF' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(
      expect.stringContaining('Muat ulang halaman'),
      expect.objectContaining({ action: expect.objectContaining({ label: 'Muat ulang' }) }),
    ));
  });

  it('says so when the PDF could not be made', async () => {
    toBlob.mockRejectedValue(new Error('offline'));
    const onDownloaded = vi.fn();
    render(<PDFDownloadButton build={() => <Document />} fileName="x.pdf" onDownloaded={onDownloaded} />);
    fireEvent.click(screen.getByRole('button', { name: 'Unduh PDF' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('PDF gagal dibuat')));
    expect(onDownloaded).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Unduh PDF' })).toBeEnabled();
  });
});
