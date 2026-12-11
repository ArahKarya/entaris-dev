import { describe, it, expect } from 'vitest';
import { decisionAccess, showsDecisionButtons, type DecisionViewer } from './decision-access';

// E7-R2 on the client: own requests and requests waiting for another role show no decision buttons;
// a super-admin's own request asks for a reason instead (owner decision #24).

const viewer = (over: Partial<DecisionViewer> = {}): DecisionViewer => ({
  userId: 'u-acc', role: 'Accountant', superAdmin: false, mayDecide: true, ...over,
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
