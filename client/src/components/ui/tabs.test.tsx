import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { Tabs, TabsList, TabsTrigger } from './tabs';

const NAMES = ['satu', 'dua', 'tiga', 'empat', 'lima'];
const TAB_WIDTH = 100;
const STRIP_WIDTH = 250;

/** jsdom has no layout: every tab is 100 px wide in a strip of 250 px. */
function fakeLayout() {
  const scrolls = (el: Element) => el.getAttribute('data-testid') === 'strip';
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) { return scrolls(this) ? NAMES.length * TAB_WIDTH : 0; });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return scrolls(this) ? STRIP_WIDTH : 0; });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.getAttribute('role') !== 'tab') return new DOMRect(0, 0, STRIP_WIDTH, 40);
    const strip = this.closest('[data-testid="strip"]') as HTMLElement;
    return new DOMRect(NAMES.indexOf(this.textContent ?? '') * TAB_WIDTH - strip.scrollLeft, 0, TAB_WIDTH, 40);
  });
}

const isInView = (name: string) => {
  const { left, right } = screen.getByRole('tab', { name }).getBoundingClientRect();
  return left >= 0 && right <= STRIP_WIDTH;
};

const triggers = NAMES.map((n) => <TabsTrigger key={n} value={n}>{n}</TabsTrigger>);
const strips = {
  'the list scrolls itself': (value: string) => (
    <Tabs value={value}><TabsList variant="underline" data-testid="strip" style={{ overflowX: 'auto' }}>{triggers}</TabsList></Tabs>
  ),
  'a wrapper scrolls': (value: string) => (
    <Tabs value={value}><div data-testid="strip" style={{ overflowX: 'auto' }}><TabsList>{triggers}</TabsList></div></Tabs>
  ),
};

describe('TabsList on a narrow screen', () => {
  beforeEach(fakeLayout);
  afterEach(() => vi.restoreAllMocks());

  it.each(Object.entries(strips))('shows the active tab on load and after a change: %s', async (_name, strip) => {
    const { rerender } = render(strip('lima'));
    expect(isInView('lima')).toBe(true);
    rerender(strip('satu'));
    await waitFor(() => expect(isInView('satu')).toBe(true));
  });

  it('does not move a strip whose active tab is visible', () => {
    render(strips['the list scrolls itself']('dua'));
    expect(screen.getByTestId('strip').scrollLeft).toBe(0);
  });
});
