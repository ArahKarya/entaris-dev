/** A refused file creates no document, and a retry uploads to the document of the first try (14.67). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('../../../lib/api', () => ({ default: { get, post, put } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { UploadAssetDocumentModal } from './UploadAssetDocumentModal';

const onClose = vi.fn();
const pdf = (body = '%PDF-1.7 isi') => new File([body], 'manual.pdf', { type: 'application/pdf' });
/** The file is read before it is accepted, so the form needs a moment. */
const pick = (file: File) =>
  act(async () => {
    fireEvent.change(screen.getByLabelText(/File/), { target: { files: [file] } });
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
const upload = () => fireEvent.click(screen.getByRole('button', { name: /Unggah/ }));

async function open() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <UploadAssetDocumentModal assetId="a1" assetLabel="ALT-1" onClose={onClose} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText(/Judul/), { target: { value: 'Manual' } });
  fireEvent.keyDown(screen.getByRole('combobox', { name: /Jenis/ }), { key: 'Enter' });
  fireEvent.keyDown(await screen.findByRole('option', { name: 'Manual alat' }), { key: 'Enter' });
}

// jsdom does not implement what the select and the menu use.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn(() => false);

describe('UploadAssetDocumentModal', { timeout: 20_000 }, () => {
  beforeEach(() => {
    [get, post, put, onClose].forEach((fn) => fn.mockReset());
    get.mockResolvedValue({ data: [{ id: 't1', code: 'MAN', name: 'Manual alat' }] });
  });

  it.each([
    ['another type', new File(['x'], 'foto.png', { type: 'image/png' })],
    ['a renamed file', pdf('PK bukan pdf')],
  ])('refuses %s before a document is created', async (_name, file) => {
    await open();
    await pick(file);
    expect(await screen.findByText(/PDF/, { selector: '[role=alert], [role=alert] *, p' })).toBeInTheDocument();
    upload();
    await waitFor(() => expect(screen.getByLabelText(/File/)).toHaveAttribute('aria-invalid', 'true'));
    expect(post).not.toHaveBeenCalled();
  });

  it('continues with the created document when the file did not arrive', async () => {
    let tries = 0;
    post.mockImplementation(async (url: string) => {
      if (url === '/ga/documents') return { data: { id: 'd1' } };
      tries += 1;
      if (tries === 1) throw new Error('network');
      return { data: {} };
    });
    put.mockResolvedValue({ data: {} });
    await open();
    await pick(pdf());
    upload();
    expect(await screen.findByText(/tidak dibuat dua kali/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Judul/), { target: { value: 'Manual baru' } });
    upload();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(post.mock.calls.filter(([url]) => url === '/ga/documents')).toHaveLength(1);
    expect(put).toHaveBeenCalledWith('/ga/documents/d1', expect.objectContaining({ title: 'Manual baru' }));
    expect(tries).toBe(2);
  });
});
