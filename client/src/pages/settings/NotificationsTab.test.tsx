import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import { NotificationsTab } from './NotificationsTab';

afterEach(async () => { await i18n.changeLanguage('id'); });

describe('NotificationsTab', () => {
  it.each(['id', 'en'])('shows the whole address in step 3 of the Telegram guide (76, %s)', async (lng) => {
    await i18n.changeLanguage(lng);
    get.mockResolvedValue({ data: {} });
    const { container } = render(<QueryClientProvider client={new QueryClient()}><NotificationsTab /></QueryClientProvider>);
    expect(await screen.findByText('https://api.telegram.org/bot<token>/getUpdates', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/\[object|<url|\{\{/);
  });
});
