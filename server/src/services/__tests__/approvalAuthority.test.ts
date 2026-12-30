import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// E7-R2: who may decide an approval request (services/approvalAuthority.ts), with the role cache
// mocked, plus the guard that every approvalRequest.create stores the required role.

const perms = vi.hoisted(() => ({
  roles: {} as Record<string, { superAdmin?: boolean; approvalsEdit?: boolean; decide?: boolean }>,
}));
vi.mock('../permissionService', () => ({
  can: async (role: string, module: string, action: string) => {
    const r = perms.roles[role];
    return !!r && (!!r.superAdmin || (module === 'approvals' && action === 'edit' && !!r.approvalsEdit));
  },
  hasCap: async (role: string, cap: string) => {
    const r = perms.roles[role];
    return !!r && (!!r.superAdmin || (cap === 'approval.decide' && !!r.decide));
  },
  isSuperAdminRole: async (role: string) => !!perms.roles[role]?.superAdmin,
}));

import {
  APPROVAL_NOT_PERMITTED, APPROVAL_ROLE_REQUIRED, APPROVAL_SCHEDULE_OWNER, APPROVAL_SELF_DECISION, approversOf, assertCanDecide, assertNotOwnTarget, HPP_RULE_TYPE, ruleDocumentType, SUPER_ADMIN_ROLE_MISSING, snapshotRequiredRoleInTx,
} from '../approvalAuthority';

const users: Record<string, { id: string; role: string; isActive: boolean; isServiceAccount?: boolean }> = {
  admin: { id: 'admin', role: 'Admin', isActive: true },
  director: { id: 'director', role: 'Direktur', isActive: true },
  accountant: { id: 'accountant', role: 'Accountant', isActive: true },
  noPerm: { id: 'noPerm', role: 'DecideOnly', isActive: true },
  gone: { id: 'gone', role: 'Direktur', isActive: false },
  robot: { id: 'robot', role: 'Direktur', isActive: true, isServiceAccount: true },
};
const findFirst = vi.fn();
const superAdminRole = vi.fn();
const asks = (tool: string, id: string) => ({ documentType: `ai_tool:${tool}`, payload: { tool, args: { id } } });
/** Requests by id; `loop` approves itself. */
const requests: Record<string, Record<string, unknown>> = {
  own: { requestedBy: 'director', scheduledBy: null, documentType: 'PurchaseInvoice', payload: {} },
  boss: { requestedBy: 'admin', scheduledBy: null, documentType: 'PurchaseInvoice', payload: {} },
  scheduled: { requestedBy: 'robot', scheduledBy: 'admin', documentType: 'ai_tool:je_create', payload: {} },
  deeper: { requestedBy: 'accountant', scheduledBy: null, ...asks('appr_approve', 'own') },
  loop: { requestedBy: 'accountant', scheduledBy: null, ...asks('appr_approve', 'loop') },
};
const db = {
  user: {
    findUnique: async ({ where }: { where: { id: string } }) => users[where.id] ?? null,
    findMany: async () => Object.values(users).filter((u) => u.isActive && !u.isServiceAccount),
  },
  approvalRule: { findFirst },
  role: { findFirst: superAdminRole },
  approvalRequest: { findUnique: async ({ where }: { where: { id: string } }) => requests[where.id] ?? null },
  paymentRequest: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'pr' ? { requesterId: 'director' } : null) },
} as unknown as Parameters<typeof assertCanDecide>[0];

const request = (over: Record<string, unknown> = {}) => ({
  requestedBy: 'staff', documentType: 'PurchaseOrder', amount: null, amountState: null, requiredRole: null, scheduledBy: null, ...over,
}) as Parameters<typeof assertCanDecide>[1];

async function refusal(p: Promise<unknown>): Promise<{ code?: string; status?: number; message?: string }> {
  return p.then(() => ({}), (e) => e);
}

beforeEach(() => {
  perms.roles = {
    Admin: { superAdmin: true },
    Direktur: { approvalsEdit: true, decide: true },
    Accountant: { approvalsEdit: true, decide: true },
    DecideOnly: { decide: true },
  };
  findFirst.mockReset();
  findFirst.mockResolvedValue(null);
});

describe('assertNotOwnTarget: approving a request to approve something', () => {
  const REASON = 'alasan yang cukup panjang';
  const check = (tool: string, id: string, actor: string, reason?: string) => assertNotOwnTarget(db, asks(tool, id) as never, actor, { reason });

  it.each([
    ['their own request', 'appr_approve', 'own', 'director', APPROVAL_SELF_DECISION],
    ['their own request, one approval further', 'appr_approve', 'deeper', 'director', APPROVAL_SELF_DECISION],
    ['a request of their schedule', 'appr_approve', 'scheduled', 'admin', APPROVAL_SCHEDULE_OWNER],
    ['their payment request', 'payreq_approve', 'pr', 'director', APPROVAL_SELF_DECISION],
    ['the settlement of it', 'payreq_settlement_approve', 'pr', 'director', APPROVAL_SELF_DECISION],
  ])('refuses %s, with a reason too', async (_label, tool, id, actor, code) => {
    expect(await refusal(check(tool, id, actor, REASON))).toMatchObject({ code, status: 403 });
  });

  it('a super-admin needs the reason that a decision on their own request needs', async () => {
    expect(await refusal(check('appr_approve', 'boss', 'admin'))).toMatchObject({ code: APPROVAL_SELF_DECISION });
    expect(await check('appr_approve', 'boss', 'admin', REASON)).toEqual({ selfDecisionReason: REASON });
  });

  it('leaves everybody else, other tools and ids that lead nowhere alone', async () => {
    const free = { selfDecisionReason: null };
    for (const [tool, id, actor] of [['appr_approve', 'own', 'admin'], ['appr_approve', 'loop', 'director'], ['appr_approve', 'gone', 'director'], ['payreq_pay', 'pr', 'director'], ['je_create', 'own', 'director']] as const) {
      expect(await check(tool, id, actor), `${tool} ${id}`).toEqual(free);
    }
  });

  it('approversOf leaves them out; a super-admin who may with a reason is the fallback', async () => {
    const of = (tool: string, id: string) => approversOf(db, request({ ...asks(tool, id), requestedBy: 'accountant' }));
    expect(await of('payreq_approve', 'pr')).toMatchObject({ others: ['admin'], self: null });
    expect(await of('appr_approve', 'scheduled')).toMatchObject({ others: ['director'], self: null });
    expect(await of('appr_approve', 'boss')).toMatchObject({ others: ['director'], self: 'admin' });
  });
});

describe('snapshotRequiredRoleInTx with a rule type of its own', () => {
  const lowered = (amount: number) => snapshotRequiredRoleInTx(db, 'ProductionRun', 9_000, undefined, { type: HPP_RULE_TYPE, amount });
  beforeEach(() => superAdminRole.mockReset().mockResolvedValue({ key: 'Admin' }));

  it('asks the rules of that type with its own amount, not those of the document', async () => {
    findFirst.mockImplementation(async ({ where }) => (where.documentType === HPP_RULE_TYPE ? { requiredRole: 'Direktur' } : { requiredRole: 'Accountant' }));
    expect(await lowered(250_000)).toBe('Direktur');
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.calls[0][0].where).toEqual({ documentType: HPP_RULE_TYPE, isActive: true, minAmount: { lte: 250_000 } });
    expect(superAdminRole).not.toHaveBeenCalled();
  });

  it('without a matching rule needs the active super admin role, whatever the rules of the document say', async () => {
    findFirst.mockImplementation(async ({ where }) => (where.documentType === HPP_RULE_TYPE ? null : { requiredRole: 'Accountant' }));
    expect(await lowered(1)).toBe('Admin');
    expect(superAdminRole.mock.calls[0][0].where).toEqual({ isSuperAdmin: true, isActive: true });
    superAdminRole.mockResolvedValue(null);
    expect(await refusal(lowered(1))).toMatchObject({ code: SUPER_ADMIN_ROLE_MISSING });
  });
});

describe('approversOf', () => {
  it.each([
    ['any decider', request()],
    ['a required role', request({ requiredRole: 'Direktur' })],
    ['a request of a decider', request({ requestedBy: 'director' })],
    ['a request of a super-admin', request({ requestedBy: 'admin', requiredRole: 'Direktur' })],
    ['a schedule of a super-admin', request({ requestedBy: 'robot', scheduledBy: 'admin' })],
    ['a schedule of the only one with the role', request({ requestedBy: 'robot', scheduledBy: 'director', requiredRole: 'Direktur' })],
  ])('names exactly those assertCanDecide lets approve: %s', async (_label, req) => {
    const may = async (id: string, reason?: string) => assertCanDecide(db, req, id, { reason }).then(() => true, () => false);
    const { others, self, cannotOpen } = await approversOf(db, req);
    // Only the super-admin sees every request here.
    expect(cannotOpen).toEqual(others.filter((id) => id !== 'admin'));
    for (const id of Object.keys(users)) {
      expect(others.includes(id), id).toBe(await may(id));
      expect(self === id, id).toBe(!(await may(id)) && (await may(id, 'alasan yang panjang')));
    }
  });
});

describe('assertCanDecide', () => {
  it('refuses an actor without the approvals module edit right, without approval.decide, or inactive', async () => {
    for (const actor of ['noPerm', 'gone', 'missing']) {
      expect(await refusal(assertCanDecide(db, request(), actor)), actor).toMatchObject({ code: APPROVAL_NOT_PERMITTED, status: 403 });
    }
    perms.roles.Accountant = { approvalsEdit: true };
    expect(await refusal(assertCanDecide(db, request(), 'accountant'))).toMatchObject({ code: APPROVAL_NOT_PERMITTED });
  });

  it('refuses the requester; a super-admin needs a reason of at least 10 characters', async () => {
    expect(await refusal(assertCanDecide(db, request({ requestedBy: 'director' }), 'director', { reason: 'alasan yang panjang' })))
      .toMatchObject({ code: APPROVAL_SELF_DECISION, status: 403, message: 'Pengajuan Anda sendiri harus diputus orang lain.' });
    expect(await refusal(assertCanDecide(db, request({ requestedBy: 'admin' }), 'admin')))
      .toMatchObject({ code: APPROVAL_SELF_DECISION, status: 403, message: 'Memutus pengajuan sendiri wajib disertai alasan minimal 10 karakter.' });
    expect(await refusal(assertCanDecide(db, request({ requestedBy: 'admin' }), 'admin', { reason: '  123456789  ' })))
      .toMatchObject({ code: APPROVAL_SELF_DECISION });
    await expect(assertCanDecide(db, request({ requestedBy: 'admin' }), 'admin', { reason: ' Satu-satunya penyetuju ' }))
      .resolves.toEqual({ selfDecisionReason: 'Satu-satunya penyetuju' });
  });

  it('refuses the maker of the schedule that asks, a super-admin with a reason too, unless they refuse the request', async () => {
    const req = request({ requestedBy: 'robot', scheduledBy: 'admin' });
    expect(await refusal(assertCanDecide(db, req, 'admin', { reason: 'alasan yang panjang' }))).toMatchObject({ code: APPROVAL_SCHEDULE_OWNER, status: 403 });
    await expect(assertCanDecide(db, req, 'admin', { refuses: true })).resolves.toEqual({ selfDecisionReason: null });
    await expect(assertCanDecide(db, req, 'director')).resolves.toEqual({ selfDecisionReason: null });
    expect(await refusal(assertCanDecide(db, request(), 'robot'))).toMatchObject({ code: APPROVAL_NOT_PERMITTED });
  });

  it('enforces the snapshot role; a super-admin may always decide', async () => {
    const req = request({ requiredRole: 'Direktur', amount: 80_000_000 });
    expect(await refusal(assertCanDecide(db, req, 'accountant')))
      .toMatchObject({ code: APPROVAL_ROLE_REQUIRED, status: 403, message: 'Pengajuan ini harus diputus oleh peran Direktur.' });
    await expect(assertCanDecide(db, req, 'director')).resolves.toEqual({ selfDecisionReason: null });
    await expect(assertCanDecide(db, req, 'admin')).resolves.toEqual({ selfDecisionReason: null });
    // The snapshot wins: the active rule is not read.
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('looks the active rule up when the snapshot is NULL', async () => {
    findFirst.mockResolvedValue({ requiredRole: 'Direktur' });
    expect(await refusal(assertCanDecide(db, request({ amount: 80_000_000 }), 'accountant'))).toMatchObject({ code: APPROVAL_ROLE_REQUIRED });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { documentType: 'PurchaseOrder', isActive: true, minAmount: { lte: 80_000_000 } },
    }));
    findFirst.mockResolvedValue(null);
    await expect(assertCanDecide(db, request({ amount: 80_000_000 }), 'accountant')).resolves.toEqual({ selfDecisionReason: null });
  });
});

describe('snapshotRequiredRoleInTx', () => {
  it('takes the active rule with the highest minimum at or below the amount; no amount counts as 0', async () => {
    findFirst.mockResolvedValue({ requiredRole: 'Direktur' });
    expect(await snapshotRequiredRoleInTx(db, 'PurchaseInvoice', 111_000_000)).toBe('Direktur');
    expect(findFirst).toHaveBeenLastCalledWith({
      where: { documentType: 'PurchaseInvoice', isActive: true, minAmount: { lte: 111_000_000 } },
      orderBy: [{ minAmount: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { requiredRole: true },
    });
    findFirst.mockResolvedValue(null);
    expect(await snapshotRequiredRoleInTx(db, 'DeliveryOrder', undefined)).toBeNull();
    expect(findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ minAmount: { lte: 0 } }) }));
  });

  // 13.W1a: an unknown value is not Rp 0.
  it.each([
    ['its value', 5_000, 'rupiah', { minAmount: { lte: 5_000 } }],
    ['Rp 0', 0, 'rupiah', { minAmount: { lte: 0 } }],
    ['no value by nature: as 0', null, 'tanpa_nilai', { minAmount: { lte: 0 } }],
    ['unknown: the highest rule', null, 'tidak_diketahui', {}],
    ['a state without its amount: the highest rule', null, 'rupiah', {}],
    ['below zero: the highest rule', -5_000, 'rupiah', {}],
    ['from before the state existed, with an amount the agent typed: the highest rule', 1, null, {}],
    ['a caller that leaves the state out: the highest rule', 1, undefined, {}],
  ])('a request of AIRA follows the AiraRequest rules: %s', async (_label, amount, amountState, bound) => {
    await snapshotRequiredRoleInTx(db, 'ai_tool:pay_record', amount, amountState);
    expect(findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { documentType: 'AiraRequest', isActive: true, ...bound }, orderBy: [{ minAmount: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
    }));
  });

  it('a rule for the tool itself, kept from 4.2.x, goes before the rules for AIRA', async () => {
    const ask = () => snapshotRequiredRoleInTx(db, 'ai_tool:pay_record', 5_000, 'rupiah');
    const typesRead = () => findFirst.mock.calls.map(([{ where }]) => where.documentType);
    findFirst.mockResolvedValueOnce({ requiredRole: 'Direktur' });
    expect(await ask()).toBe('Direktur');
    expect(typesRead()).toEqual(['ai_tool:pay_record']);
    findFirst.mockReset();
    findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ requiredRole: 'Accountant' });
    expect(await ask()).toBe('Accountant');
    expect(typesRead()).toEqual(['ai_tool:pay_record', 'AiraRequest']);
  });

  it('maps only ai_tool:* to the type of the rules for AIRA', () => {
    expect(['ai_tool:pi_create', 'PurchaseInvoice', 'AiraRequest', 'ai_toolx'].map(ruleDocumentType)).toEqual(['AiraRequest', 'PurchaseInvoice', 'AiraRequest', 'ai_toolx']);
  });
});

// Guard: every approvalRequest.create outside tests stores requiredRole from snapshotRequiredRoleInTx,
// so no request skips the role its rule asks for. A new creator fails here until it does.
const SRC = path.resolve(__dirname, '..', '..');
const CREATORS = [
  'mcp/queue.ts', 'routes/approvals.ts', 'services/approvalEditRequests.ts', 'services/approvalGate.ts', 'services/purchaseOrderSubmit.ts',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sourceFiles(full);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [full] : [];
  });
}

describe('approvalRequest.create guard', () => {
  it('every creator sets requiredRole and its origin through their snapshot', () => {
    const found: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      const rel = path.relative(SRC, file).split(path.sep).join('/');
      for (const m of text.matchAll(/approvalRequest\s*\.\s*create\s*\(/g)) {
        found.push(rel);
        // The data block of this create (up to the next blank line or create) names the snapshot.
        const block = text.slice(m.index, m.index + 800);
        expect(block, `${rel}: approvalRequest.create without requiredRole`).toMatch(/requiredRole:\s*await snapshotRequiredRoleInTx\(/);
        expect(block, `${rel}: approvalRequest.create without its origin`).toContain('...(await requestOriginInTx(');
      }
    }
    expect(found.sort()).toEqual([...CREATORS].sort());
  });

  it('every caller of a creator passes the session, so a request of an agent is known as one', () => {
    const calls: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/(?<!function )\b(queueApproval|queueEditApproval|postDraftForApproval|submitPurchaseOrderInTx|submitPurchaseOrderDraftInTx)\(\s*(?:prisma|tx)\b/g)) {
        calls.push(m[1]);
        expect(text.slice(m.index, m.index + 700).split(/\n\s*\n/)[0], `${path.relative(SRC, file)}: ${m[1]} without session`).toMatch(/\bsession\b|, req\.user[,)]/);
      }
    }
    expect([...new Set(calls)]).toHaveLength(5);
  });
});
