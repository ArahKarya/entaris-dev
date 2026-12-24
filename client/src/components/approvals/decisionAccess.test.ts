import { describe, it, expect } from 'vitest';
import { decisionAccess, mayOnlyReject, showsDecisionButtons, type DecisionViewer } from './decision-access';

// E7-R2 on the client: own requests and requests waiting for another role show no decision buttons;
// a super-admin's own request asks for a reason instead (owner decision #24).

const viewer = (over: Partial<DecisionViewer> = {}): DecisionViewer => ({
  userId: 'u-acc', role: 'Accountant', superAdmin: false, mayDecide: true, mayRun: true, ...over,
});

describe('decisionAccess', () => {
  it('lets a decider decide someone else\'s request without a required role', () => {
    expect(decisionAccess({ requestedBy: 'u-staff', requiredRole: null }, viewer())).toEqual({ kind: 'decide' });
  });

  it('hides the decision on the decider\'s own request', () => {
    const access = decisionAccess({ requestedBy: 'u-acc', requiredRole: null }, viewer());
    expect(access).toEqual({ kind: 'own' });
    expect(showsDecisionButtons(access)).toBe(false);
  });

  it('asks a super-admin for a reason on their own request', () => {
    const access = decisionAccess({ requestedBy: 'u-admin' }, viewer({ userId: 'u-admin', role: 'Admin', superAdmin: true }));
    expect(access).toEqual({ kind: 'selfWithReason' });
    expect(showsDecisionButtons(access)).toBe(true);
  });

  it('waits for the required role', () => {
    const access = decisionAccess({ requestedBy: 'u-staff', requiredRole: 'Direktur' }, viewer());
    expect(access).toEqual({ kind: 'otherRole', requiredRole: 'Direktur' });
    expect(showsDecisionButtons(access)).toBe(false);
  });

  it('lets the required role and a super-admin decide', () => {
    expect(decisionAccess({ requestedBy: 'u-staff', requiredRole: 'Direktur' }, viewer({ role: 'Direktur' })).kind).toBe('decide');
    expect(decisionAccess({ requestedBy: 'u-staff', requiredRole: 'Direktur' }, viewer({ userId: 'u-admin', role: 'Admin', superAdmin: true })).kind).toBe('decide');
  });

  it('shows nothing without the right to decide', () => {
    expect(decisionAccess({ requestedBy: 'u-staff' }, viewer({ mayDecide: false }))).toEqual({ kind: 'none' });
    expect(decisionAccess({ requestedBy: 'u-staff' }, viewer({ userId: null }))).toEqual({ kind: 'none' });
  });
});

// PR-13.C2a: a request that waits for its requester's own press.
describe('decisionAccess on a request with confirmMode self', () => {
  const now = new Date('2605-03-10T03:00:00Z');
  const own = { requestedBy: 'u-acc', confirmMode: 'self', expiresAt: '2605-03-10T03:00:01Z' };

  it('its requester runs it, also without the right to decide, until it expires', () => {
    expect(decisionAccess(own, viewer({ mayDecide: false }), now)).toEqual({ kind: 'run', expired: false, mayReject: false });
    expect(decisionAccess(own, viewer({ superAdmin: true }), now)).toEqual({ kind: 'run', expired: false, mayReject: true });
    expect(decisionAccess({ ...own, expiresAt: now.toISOString() }, viewer(), now)).toMatchObject({ kind: 'run', expired: true });
    expect(decisionAccess(own, viewer({ mayDecide: false, mayRun: false }), now)).toEqual({ kind: 'none' });
  });

  it('somebody else can at most reject it, also once it expired: whoever may decide such a request', () => {
    const boss = { userId: 'u-boss' };
    for (const [over, target, mayReject] of [
      [boss, {}, true],
      [{ ...boss, superAdmin: true }, { requiredRole: 'Direktur' }, true],
      [{ ...boss, role: 'Direktur' }, { requiredRole: 'Direktur' }, true],
      [boss, { requiredRole: 'Direktur' }, false],
      [{ ...boss, mayDecide: false }, {}, false],
      [{ userId: null }, {}, false],
    ] as const) {
      const access = decisionAccess({ ...own, ...target }, viewer(over), now);
      expect(access).toEqual({ kind: 'runByOther', expired: false, mayReject });
      expect([showsDecisionButtons(access), mayOnlyReject(access)]).toEqual([false, mayReject]);
    }
    expect(decisionAccess({ ...own, expiresAt: now.toISOString() }, viewer(boss), now)).toEqual({ kind: 'runByOther', expired: true, mayReject: true });
  });
});
