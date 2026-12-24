import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET ??= 'unit-test-jwt-secret-value-0123456789'; });

import { CONTROL_TOOLS, type HumanOnlyOption } from '../../mcp/toolPolicy';
import { CONTROL_AUDIT_TOOLS } from '../airaControlText';
import { DECISION_TEXT } from '../airaDailySummary';

const lockedBy = (option: HumanOnlyOption) => [...CONTROL_TOOLS].filter(([, lock]) => lock.option === option).map(([name]) => name).sort();

describe('control tools of the daily summary', () => {
  it('are the 24 that an Admin can leave to people: a new one is told about as well', () => {
    expect(Object.keys(DECISION_TEXT).sort()).toEqual(lockedBy('putusan_oleh_orang'));
    // The edit of a payment request is told for its bank account; it is no control tool.
    expect([...CONTROL_AUDIT_TOOLS].filter((name) => name !== 'payreq_update').sort()).toEqual(lockedBy('kendali_oleh_orang'));
    expect(CONTROL_TOOLS.size).toBe(24);
  });
});
