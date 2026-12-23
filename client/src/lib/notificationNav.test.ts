import { describe, expect, it } from 'vitest';
import { AIRA_SUMMARY_TYPE, bellLink, notificationLink } from './notificationNav';

describe('AIRA daily summary', () => {
  it('opens in full from the bell, and the filtered call history from there', () => {
    const n = { type: AIRA_SUMMARY_TYPE, metadata: { link: '/settings?tab=agentic&summary=true' } };
    expect(bellLink(n, 'Admin')).toBe('/notifications?type=aira_daily_summary');
    expect(notificationLink(n, 'Admin')).toBe('/settings?tab=agentic&summary=true');
    expect(bellLink({ type: 'low_stock' }, 'Admin')).toBe('/inventory');
  });
});
