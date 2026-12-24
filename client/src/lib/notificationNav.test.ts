import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIRA_SUMMARY_TYPE, bellLink, notificationLink } from './notificationNav';

const as = (caps: string[]) => vi.stubGlobal('localStorage', {
  getItem: () => JSON.stringify({ id: 'u', role: 'Direktur', permissions: { approvals: { view: true, edit: true } }, caps }),
});
afterEach(() => vi.unstubAllGlobals());

describe('notificationLink of a waiting request', () => {
  it('opens the approvals page for whoever decides it, whatever their role is called', () => {
    as(['approval.decide']);
    expect(notificationLink({ type: 'approval_pending', metadata: { documentType: 'PurchaseInvoice' } }, 'Direktur')).toBe('/approvals');
    // What became of their own request is still shown in the module.
    expect(notificationLink({ type: 'approval_approved', metadata: { documentType: 'ProductionRun' } }, 'Direktur')).toBe('/inventory');
    // So is a request that ran out of time.
    expect(notificationLink({ type: 'approval_expired', metadata: { documentType: 'ai_tool:gr_create' } }, 'Accountant')).toBe('/approvals');
    expect(notificationLink({ type: 'approval_expired', metadata: { documentType: 'ai_tool:gr_create' } }, 'Direktur')).toBe('/purchase');
    as([]);
    expect(notificationLink({ type: 'approval_pending', metadata: {} }, 'Direktur')).toBe('/purchase');
  });
});

describe('AIRA daily summary', () => {
  it('opens in full from the bell, and the filtered call history from there', () => {
    const n = { type: AIRA_SUMMARY_TYPE, metadata: { link: '/settings?tab=agentic&summary=true' } };
    expect(bellLink(n, 'Admin')).toBe('/notifications?type=aira_daily_summary');
    expect(notificationLink(n, 'Admin')).toBe('/settings?tab=agentic&summary=true');
    expect(bellLink({ type: 'low_stock' }, 'Admin')).toBe('/inventory');
  });
});
