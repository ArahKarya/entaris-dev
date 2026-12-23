import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post, viewer } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), viewer: { mayDecide: true } }));
vi.mock('@/lib/api', () => ({ default: { get, post } }));
vi.mock('@/components/approvals/decision-access', () => ({ decisionViewer: () => viewer }));

import { McpCallsCard } from './McpCallsCard';

const row = (id: string, decision: string) => ({
  id, tokenId: 't', tokenName: 'aira', actorUserId: 'u', actorName: 'Budi', channel: null, tool: `tool_${id}`, risk: 'critical', decision,
  httpStatus: null, durationMs: 5, approvalId: null, error: null, createdAt: '2026-10-01T03:00:00Z',
});
const show = () => render(
  <MemoryRouter><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><McpCallsCard /></QueryClientProvider></MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  viewer.mayDecide = true;
  get.mockImplementation(async (url: string) => ({ data: url === '/ai/mcp/calls' ? { data: [row('a', 'uncertain'), row('b', 'allowed')], total: 2, page: 1, limit: 25 } : [] }));
  post.mockResolvedValue({ data: { ok: true } });
});

// The first render of the whole card is slow on a busy machine.
const WAIT = { timeout: 10_000 };

describe('McpCallsCard', { timeout: 20_000 }, () => {
  it('closes only an uncertain call, with the answer chosen', async () => {
    show();
    await screen.findAllByText('tool_a', {}, WAIT);
    const buttons = screen.getAllByRole('button', { name: 'Belum tercatat' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/ai/mcp/calls/a/resolve', { outcome: 'belum_tercatat' }), WAIT);
  });

  it('shows no buttons to someone who may not decide approvals', async () => {
    viewer.mayDecide = false;
    show();
    await screen.findAllByText('tool_a', {}, WAIT);
    expect(screen.queryByRole('button', { name: 'Sudah tercatat' })).toBeNull();
  });
});
