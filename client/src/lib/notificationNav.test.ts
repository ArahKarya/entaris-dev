import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIRA_SUMMARY_TYPE, bellLink, notificationLink } from './notificationNav';

describe('AIRA daily summary', () => {
  it('opens in full from the bell, and the filtered call history from there', () => {
    const n = { type: AIRA_SUMMARY_TYPE, metadata: { link: '/settings?tab=agentic&summary=true' } };
    expect(bellLink(n)).toBe('/notifications?type=aira_daily_summary');
    expect(notificationLink(n)).toBe('/settings?tab=agentic&summary=true');
    expect(bellLink({ type: 'low_stock' })).toBe('/inventory');
  });
});

const as = (approvals: boolean) => vi.stubGlobal('localStorage', {
  getItem: () => JSON.stringify({ id: 'u', role: 'Peran', permissions: approvals ? { approvals: { view: true } } : {}, caps: [] }),
});
afterEach(() => vi.unstubAllGlobals());

describe('notificationLink of an approval request (42)', () => {
  const TYPES = ['approval_pending', 'approval_approved', 'approval_rejected', 'approval_revision', 'approval_failed', 'approval_expired', 'approval_confirm'];

  it('opens the request itself, for a decider and for its requester alike', () => {
    as(true);
    for (const type of TYPES) {
      expect(notificationLink({ type, metadata: { documentType: 'ProductionRun', requestId: 'r 1' } }), type).toBe('/approvals?request=r%201');
    }
    // Several requests told at once name none.
    expect(notificationLink({ type: 'approval_pending', metadata: { burstOf: 'u-2' } })).toBe('/approvals');
  });

  it('opens it on the approval tab of the module without the right on the approvals page', () => {
    as(false);
    const link = (documentType: string) => notificationLink({ type: 'approval_revision', metadata: { documentType, requestId: 'r1' } });
    expect(link('ProductionRunEdit')).toBe('/inventory?tab=production&view=approval&request=r1');
    expect(link('PurchaseInvoice')).toBe('/purchase?tab=approval&request=r1');
  });
});
