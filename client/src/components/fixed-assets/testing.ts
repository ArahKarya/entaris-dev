/** Shared by the fixed asset component tests: what jsdom lacks for Radix, and choosing in a Select or picker. */
import { configure, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';

export function stubRadixDom(): void {
  // One role query over a whole dialog can take a second on a busy machine.
  configure({ asyncUtilTimeout: 10_000 });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
}

/** Radix Select: opened and chosen from the keyboard (jsdom has no pointer events). */
export async function chooseOption(label: RegExp, option: string | RegExp): Promise<void> {
  fireEvent.keyDown(screen.getByRole('combobox', { name: label }), { key: 'Enter' });
  fireEvent.keyDown(await screen.findByRole('option', { name: option }), { key: 'Enter' });
  // The Select takes the focus back a moment later, which would close a picker opened before that.
  await waitFor(() => expect(screen.getByRole('combobox', { name: label })).toHaveFocus());
}

/** Searchable picker (ComboField). */
export async function pick(label: RegExp, option: RegExp): Promise<void> {
  fireEvent.click(screen.getByRole('combobox', { name: label }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}

export const type = (label: RegExp, value: string): void => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
