import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ createMany: vi.fn(), findMany: vi.fn(), push: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { notification: { createMany: m.createMany }, user: { findMany: m.findMany } } }));
vi.mock('../telegramService', () => ({ isPersonalTelegramOn: async () => true, pushTelegram: vi.fn(), pushTelegramToUser: m.push }));
vi.mock('../permissionService', () => ({ hasCap: async () => false }));

import { prisma } from '../../lib/prisma';
import { notifyUsers } from '../notificationService';

const input = { userIds: ['u'], type: 'aira_daily_summary', title: 'Ringkasan', message: 'lengkap' };

describe('notifyUsers on Telegram', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.createMany.mockResolvedValue({ count: 1 });
    m.findMany.mockResolvedValue([{ telegramChatId: '1', role: 'Admin' }]);
  });

  it('sends the short text when there is one; the app keeps the whole message', async () => {
    expect(await notifyUsers(prisma, input, { telegramMessage: 'pendek' })).toBe(1);
    expect(m.createMany.mock.calls[0][0].data[0].message).toBe('lengkap');
    await vi.waitFor(() => expect(m.push).toHaveBeenCalledWith(expect.objectContaining({ message: 'pendek' })));
  });

  it('sends the message itself otherwise', async () => {
    await notifyUsers(prisma, input);
    await vi.waitFor(() => expect(m.push).toHaveBeenCalledWith(expect.objectContaining({ message: 'lengkap' })));
  });

  it('writes to each person in their own language', async () => {
    m.findMany.mockResolvedValue([{ telegramChatId: '1', role: 'Admin', language: 'en' }, { telegramChatId: '2', role: 'Admin', language: 'id' }]);
    await notifyUsers(prisma, { userIds: ['u', 'v'], type: 'low_stock', title: 'Stok Rendah', message: 'Stok Beras (B-1) tersisa 2, di bawah minimum 5.' });
    await vi.waitFor(() => expect(m.push).toHaveBeenCalledTimes(2));
    expect(m.push).toHaveBeenCalledWith(expect.objectContaining({ chatId: '1', title: 'Low stock', message: 'Stock of Beras (B-1) is 2, below the minimum of 5.' }));
    expect(m.push).toHaveBeenCalledWith(expect.objectContaining({ chatId: '2', title: 'Stok Rendah' }));
  });
});
