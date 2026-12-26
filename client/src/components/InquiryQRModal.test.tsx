// Audit 25: the QR dialog saves nothing, so closing it must not claim that input is lost.
import { beforeAll, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppRouter } from '@/app/UnsavedChangesGate';
import InquiryQRModal from './InquiryQRModal';

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as never;
});

it('closes without a question after another source is chosen', async () => {
  const onClose = vi.fn();
  render(<AppRouter><InquiryQRModal isOpen onClose={onClose} /></AppRouter>);
  const source = await screen.findByRole('combobox');
  const before = source.textContent;
  source.focus();
  fireEvent.click(source);
  fireEvent.click(await screen.findByRole('option', { name: /Instagram/ }));
  await waitFor(() => expect(source.textContent).not.toBe(before));
  fireEvent.keyDown(source, { key: 'Escape' });
  expect(onClose).toHaveBeenCalled();
  expect(screen.queryByText('Buang perubahan?')).not.toBeInTheDocument();
});
