/**
 * Guard options of the AIRA layer (plan step 13 §2.11, PR-13.C0, fixture year 2632), over HTTP to /mcp
 * and through the real /api chain: who may switch one, what the audit trail keeps, what the first two
 * do to an agent of an Admin on level Langsung, and what happens when the table cannot be read. That
 * nothing changes while they are off is airaDirectParity.integration.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null, blockError: undefined as Error | undefined }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { translateMessage } from '../../i18n/translateMessage';
import { readAiraSwitches, setAiraSwitch } from '../../services/airaSwitches';
import { queueApproval } from '../../services/approvalGate';
import { invalidatePermissionCache } from '../../services/permissionService';
import { purgeAuditRows } from '../helpers/auditPurge';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2632;
const DAY = `${Y}-05-10`;
const REASON = 'Uji pilihan pengaman';
const AUDIT = 'AIRA_SWITCH_CHANGED';
const OPTIONS = ['wajib_kunci', 'tahan_sesudah_tak_pasti', 'putusan_oleh_orang', 'kendali_oleh_orang', 'kunci_auto', 'tahan_antrean_dicabut', 'batas_pending', 'konfirmasi_sendiri', 'grup_ringkas', 'satu_panggilan', 'argumen_ketat'];
const mcp = new McpHarness();
/** The features of 13.W0 in the same list (airaFeatureOff.integration.test.ts). */
const FEATURES_OFF = ['direct_limits', 'cloud_oauth', 'opening_tools'].map((key) => expect.objectContaining({ key, kind: 'fitur', enabled: false }));

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
afterEach(() => { mcp.fault = null; state.blockError = undefined; });

const put = (as: Person, key: string, body: unknown, via?: 'mcp') => mcp.api(as, 'PUT', `/ai/mcp/switches/${key}`, body, { via });
async function turn(admin: Person, key: string, enabled: boolean) {
  const { status, body } = await put(admin, key, { enabled, reason: REASON });
  expect(status, JSON.stringify(body)).toBe(200);
}
const switches = (tx: Tx) => tx.airaSwitch.findMany({ orderBy: { key: 'asc' }, select: { key: true, kind: true, enabled: true } });

interface Books { tx: Tx; w: PaymentFlowWorld; admin: Person; token: McpToken; entry: (amount: number) => Record<string, unknown>; posted: (amount: number) => Promise<number> }

/** An Admin on level Langsung with a small ledger in the fixture year; at the end the reports still agree. */
const withBooks = (fn: (b: Books) => Promise<void>) => () => inRollback(state, async (tx) => {
  const w = await createPaymentFlowWorld(tx, Y);
  const admin = await airaAdmin(tx, 'direct');
  const narration = (amount: number) => `IT-13C0 jurnal ${amount}`;
  await fn({
    tx, w, admin, token: await mcpToken(admin),
    entry: (amount) => ({ date: DAY, narration: narration(amount), items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }] }),
    posted: (amount) => tx.journalEntry.count({ where: { narration: narration(amount) } }),
  });
  await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id, w.supplierA.id] });
});

d('AIRA guard options: who switches them', () => {
  it('lists every option as off on an empty table, and a row of an unknown key counts for nothing', () => inRollback(state, async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    await tx.airaSwitch.create({ data: { key: 'tidak_dikenal', kind: 'pengaman', enabled: true } });
    expect((await readAiraSwitches(tx)).on.size).toBe(0);
    const off = { kind: 'pengaman', enabled: false, reason: null, changedAt: null, changedByName: null };
    expect((await mcp.api(admin, 'GET', '/ai/mcp/switches')).body).toEqual({ data: [...OPTIONS.map((key) => ({ key, ...off })), ...FEATURES_OFF], canChange: true });
    const manager = await createCapUser(tx, ['rbac.manage'], { perms: { settings: 'edit' } });
    expect((await mcp.api(manager, 'GET', '/ai/mcp/switches')).body).toMatchObject({ canChange: false });
    expect((await mcp.api(await createCapUser(tx, [], { perms: { settings: 'edit' } }), 'GET', '/ai/mcp/switches')).status).toBe(403);
  }), 60_000);

  it('refuses everyone but an active super-admin in their own session, and a change without a reason', () => inRollback(state, async (tx) => {
    const [admin, demoted, inactive] = [await airaAdmin(tx, 'direct'), await airaAdmin(tx, 'direct'), await airaAdmin(tx, 'direct')];
    const accountant = await createCapUser(tx, [], { perms: { settings: 'edit' } });
    const manager = await createCapUser(tx, ['rbac.manage'], { perms: { settings: 'edit' } });
    await tx.user.update({ where: { id: demoted.userId }, data: { role: manager.role } });
    await tx.user.update({ where: { id: inactive.userId }, data: { isActive: false } });
    await turn(admin, 'wajib_kunci', true);
    const [before, audits] = [await switches(tx), await tx.auditLog.count({ where: { action: AUDIT } })];

    const change = { enabled: false, reason: REASON };
    expect((await put(accountant, 'wajib_kunci', change)).status).toBe(403);
    // The demoted person's JWT still names the super-admin role.
    for (const [who, via] of [[manager], [admin, 'mcp'], [demoted]] as [Person, 'mcp'?][]) {
      expect(await put(who, 'wajib_kunci', change, via), who.role).toMatchObject({ status: 403, body: { code: 'AIRA_SWITCH_ADMIN_ONLY' } });
    }
    expect([401, 403]).toContain((await put(inactive, 'wajib_kunci', change)).status);
    for (const reason of [undefined, null, '', '   pendek   ']) {
      expect(await put(admin, 'wajib_kunci', { enabled: false, reason })).toMatchObject({ status: 400, body: { code: 'AIRA_SWITCH_REASON_REQUIRED' } });
    }
    for (const key of ['tidak_dikenal', 'toString']) {
      expect(await put(admin, key, change)).toMatchObject({ status: 404, body: { code: 'AIRA_SWITCH_UNKNOWN' } });
    }
    expect((await put(admin, 'wajib_kunci', { reason: REASON })).status).toBe(400);
    expect(await switches(tx)).toEqual(before);
    expect(await tx.auditLog.count({ where: { action: AUDIT } })).toBe(audits);
  }), 60_000);

  it('keeps one audit row per change with the old and new value, reason, person and address', () => inRollback(state, async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    await turn(admin, 'wajib_kunci', false); // already off: no row, no audit
    expect(await tx.airaSwitch.count()).toBe(0);
    for (const enabled of [true, true, false]) await turn(admin, 'wajib_kunci', enabled);
    const rows = await tx.auditLog.findMany({ where: { action: AUDIT, userId: admin.userId }, orderBy: { createdAt: 'asc' } });
    const row = (from: boolean, to: boolean) => ({
      entityType: 'aira_switches', entityId: 'wajib_kunci', oldValues: { enabled: from }, newValues: { enabled: to, reason: REASON }, ipAddress: expect.any(String),
    });
    expect(rows).toHaveLength(2);
    expect(rows).toMatchObject([row(false, true), row(true, false)]);
    const { data } = (await mcp.api(admin, 'GET', '/ai/mcp/switches')).body;
    const { fullName } = await tx.user.findUniqueOrThrow({ where: { id: admin.userId } });
    expect(data[0]).toMatchObject({ enabled: false, reason: REASON, changedAt: expect.any(String), changedByName: fullName });
  }), 60_000);

  it('audit row refused by the database: switching a guard on still works, switching it off does not', () => inRollback(state, async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    await tx.$executeRawUnsafe(`ALTER TABLE audit_trail ADD CONSTRAINT it_13c0_no_switch_audit CHECK (action <> '${AUDIT}') NOT VALID`);
    await turn(admin, 'wajib_kunci', true);
    expect((await put(admin, 'wajib_kunci', { enabled: false, reason: REASON })).status).toBe(500);
    expect(await switches(tx)).toEqual([{ key: 'wajib_kunci', kind: 'pengaman', enabled: true }]);
    expect(await tx.auditLog.count({ where: { action: AUDIT, userId: admin.userId } })).toBe(0);
  }), 60_000);

  it('race on separate connections: four people switch one option at once, one change and one audit row', async () => {
    const db = state.real!;
    const before = await db.airaSwitch.findUnique({ where: { key: 'wajib_kunci' } });
    await db.airaSwitch.deleteMany({ where: { key: 'wajib_kunci' } });
    const admins = await Promise.all([0, 1, 2, 3].map(() => airaAdmin(db as unknown as Tx, 'read')));
    const ids = admins.map((a) => a.userId);
    try {
      await Promise.all(admins.map((actor) => setAiraSwitch({ key: 'wajib_kunci', enabled: true, reason: REASON, actor: { userId: actor.userId } })));
      expect(await db.auditLog.count({ where: { action: AUDIT, userId: { in: ids } } })).toBe(1);
      expect(await db.airaSwitch.count({ where: { key: 'wajib_kunci', enabled: true, changedBy: { in: ids } } })).toBe(1);
    } finally {
      await db.airaSwitch.deleteMany({ where: { key: 'wajib_kunci' } });
      if (before) await db.airaSwitch.create({ data: before });
      await purgeAuditRows(db, { userId: { in: ids } });
      await db.user.deleteMany({ where: { id: { in: ids } } });
      await db.role.deleteMany({ where: { key: { in: admins.map((a) => a.role) } } });
      invalidatePermissionCache();
    }
  }, 60_000);
});

d('AIRA guard options: what they do', () => {
  it('wajib_kunci: from the next call on a write without a key is refused on every level; reads, previews and keyed writes work', withBooks(async ({ tx, admin, token, entry, posted }) => {
    await turn(admin, 'wajib_kunci', true);
    const refused = { ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', error: expect.stringContaining('Panggilan tulis wajib membawa kunci pengulangan') };
    expect((await mcp.call(token, 'je_create', entry(1_000))).body).toMatchObject(refused);
    expect((await mcp.call(token, 'panggil_tool', { tool: 'je_create', args: entry(1_000) })).body).toMatchObject(refused);
    expect(await tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'je_create' } })).toMatchObject({ decision: 'denied', error: 'idempotency_key_required', httpStatus: 400 });
    expect(await posted(1_000)).toBe(0);

    const clerk = await mcpToken(await airaAccountant(tx, 'standard'));
    expect((await mcp.call(clerk, 'je_create', entry(1_000))).body).toMatchObject(refused);
    expect((await mcp.call(clerk, 'je_create', { ...entry(1_000), idempotencyKey: 's-1' })).body).toMatchObject({ ok: true, status: 'pending_approval' });

    expect((await mcp.call(token, 'je_list')).body).toMatchObject({ ok: true, status: 200 });
    expect((await mcp.call(token, 'pratinjau_tool', { tool: 'je_create', args: entry(1_000) })).body).toMatchObject({ ok: true, tindakan: 'langsung' });
    expect((await mcp.call(token, 'je_create', { ...entry(1_000), idempotencyKey: 'k-1' })).body).toMatchObject({ ok: true, status: 201 });
    expect((await mcp.call(token, 'panggil_tool', { tool: 'je_create', args: entry(1_001), idempotencyKey: 'k-2' })).body).toMatchObject({ ok: true, status: 201 });

    await turn(admin, 'wajib_kunci', false);
    expect((await mcp.call(token, 'je_create', entry(1_002))).body).toMatchObject({ ok: true, status: 201 });
  }), 90_000);

  it('tahan_sesudah_tak_pasti: money calls of that person and tool wait for a person until the outcome is known', withBooks(async ({ tx, w, admin, token, entry, posted }) => {
    await turn(admin, 'tahan_sesudah_tak_pasti', true);
    const call = (args: Record<string, unknown>) => mcp.call(token, 'je_create', args);
    expect((await call(entry(1_999))).body).toMatchObject({ ok: true, status: 201 });
    mcp.fault = { kind: 'lost', path: '/journals' };
    expect((await call({ ...entry(2_000), idempotencyKey: 'j-1' })).body).toMatchObject({ needs_check: true });

    const waits = { ok: true, status: 'pending_approval', ditahan_oleh: 'tahan_sesudah_tak_pasti', message: expect.stringContaining('Tahan transaksi berikutnya') };
    const other = (await call(entry(2_001))).body;
    expect(other).toMatchObject(waits);
    expect((await mcp.call(token, 'pratinjau_tool', { tool: 'je_create', args: entry(2_002) })).body).toMatchObject({ tindakan: 'persetujuan', perlu_konfirmasi: true });
    // The same arguments: first the look at the data, and "checked" does not get around the option.
    expect((await call({ ...entry(2_000), idempotencyKey: 'j-2' })).body).toMatchObject({ needs_check: true, sebelumnya: { status: 'tercatat' } });
    // That look found the answer, so nothing is uncertain any more.
    expect((await call(entry(2_003))).body).toMatchObject({ ok: true, status: 201 });
    mcp.fault = { kind: 'error', path: '/journals' };
    await call({ ...entry(2_004), idempotencyKey: 'j-3' });
    expect((await call({ ...entry(2_004), sudahDicek: true })).body).toMatchObject(waits);
    expect((await call(entry(2_005))).body).toMatchObject(waits);
    expect([await posted(2_000), await posted(2_001), await posted(2_004), await posted(2_005)]).toEqual([1, 0, 1, 0]);

    // Another tool, a draft, a read and another person go on.
    expect((await mcp.call(token, 'party_create', { name: 'IT-13C0 pihak', partyType: 'Customer' })).body).toMatchObject({ ok: true, status: 201 });
    expect((await mcp.call(token, 'je_list')).body).toMatchObject({ ok: true, status: 200 });
    await tx.mcpCallLog.create({ data: { tokenId: token.id, actorUserId: admin.userId, tool: 'appr_request_create', risk: 'write', argsHash: 'x', decision: 'uncertain' } });
    expect((await mcp.call(token, 'appr_request_create', { documentType: 'PurchaseOrder', documentNumber: 'IT-13C0', amount: 1 })).body).toMatchObject({ ok: true, status: 200 });
    const colleague = await airaAdmin(tx, 'direct');
    expect((await mcp.call(token, 'je_create', entry(2_006), { uid: colleague.userId, ch: 'telegram' })).body).toMatchObject({ ok: true, status: 201 });

    // An agent of an Admin decides ordinary requests as before, but not one this option made.
    const agent = await mcpToken(colleague);
    const notes = 'Disetujui oleh agen untuk uji';
    for (const name of ['appr_approve', 'appr_reject', 'appr_request_revision']) {
      const answer = await mcp.call(agent, name, { id: other.approvalId, notes });
      expect(answer.body, name).toMatchObject({ ok: false, status: 403, details: { code: 'APPROVAL_HUMAN_ONLY' } });
    }
    expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id: other.approvalId } })).toMatchObject({ status: 'Pending', payload: { hanya_orang: 'tahan_sesudah_tak_pasti' } });
    const ordinary = await queueApproval(tx, { documentType: 'PurchaseInvoice', payload: { partyId: w.supplierA.id }, amount: 1, requestedBy: admin.userId });
    expect((await mcp.call(agent, 'appr_reject', { id: ordinary.id, notes })).body).toMatchObject({ ok: true, status: 200 });
    expect((await mcp.api(colleague, 'POST', `/approvals/requests/${other.approvalId}/approve`, {})).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await posted(2_001)).toBe(1);

    // A person closes the uncertain call, or the option goes off: direct again.
    const row = await tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'je_create', decision: 'uncertain' } });
    expect((await mcp.api(admin, 'POST', `/ai/mcp/calls/${row.id}/resolve`, { outcome: 'sudah_tercatat' })).status).toBe(200);
    expect((await call(entry(2_007))).body).toMatchObject({ ok: true, status: 201 });
    await tx.mcpCallLog.create({ data: { tokenId: token.id, actorUserId: admin.userId, tool: 'je_create', risk: 'critical', argsHash: 'x', decision: 'uncertain' } });
    expect((await call(entry(2_008))).body).toMatchObject(waits);
    await turn(admin, 'tahan_sesudah_tak_pasti', false);
    expect((await call(entry(2_009))).body).toMatchObject({ ok: true, status: 201, peringatan: expect.stringContaining('belum pasti') });
  }), 120_000);

  it('tahan_sesudah_tak_pasti: a call that would wait anyway is held as well, and the approver reads why', withBooks(async ({ tx, admin, token, entry, posted }) => {
    const approver = await airaAdmin(tx, 'direct');
    const agent = await mcpToken(approver);
    // notifyAdmins looks for the role key Admin.
    const { userId: reader } = await createCapUser(tx, []);
    await tx.user.update({ where: { id: reader }, data: { role: 'Admin' } });
    const noticeOf = async (requestId: string) => (await tx.notification.findFirstOrThrow({ where: { userId: reader, metadata: { path: ['requestId'], equals: requestId } } })).message;
    const group = { uid: admin.userId, ch: 'telegram' as const, gf: true };
    const inGroup = async (amount: number) => (await mcp.call(token, 'je_create', { ...entry(amount), sudahDicek: true }, group)).body;
    const decide = async (id: string) => (await mcp.call(agent, 'appr_approve', { id, notes: 'Sudah dicek, lanjutkan' })).body;
    const uncertain = (tool: string) => tx.mcpCallLog.create({ data: { tokenId: token.id, actorUserId: admin.userId, tool, risk: 'critical', argsHash: 'x', decision: 'uncertain' } });
    const WARNING = 'Sebelum menyetujui, cek apakah transaksinya sudah tercatat.';

    // Option off, or on without an uncertain call: an ordinary request, which an agent may decide.
    await uncertain('je_create');
    const plain = [await inGroup(4_000)];
    await tx.mcpCallLog.deleteMany({ where: { tool: 'je_create', decision: 'uncertain' } });
    await turn(admin, 'tahan_sesudah_tak_pasti', true);
    plain.push(await inGroup(4_001));
    for (const answer of plain) {
      expect(answer).toMatchObject({ ok: true, status: 'pending_approval' });
      expect(answer).not.toHaveProperty('ditahan_oleh');
      expect(await noticeOf(answer.approvalId)).toMatch(/^\S.* \(via AIRA\/telegram\) meminta: /);
      expect(await decide(answer.approvalId)).toMatchObject({ ok: true, status: 200 });
    }

    await uncertain('je_create');
    const held = [await inGroup(4_002)];
    await tx.aiToolConfig.create({ data: { toolName: 'je_create', enabled: true, tier: 'must_approve' } });
    held.push((await mcp.call(token, 'je_create', entry(4_003))).body);
    for (const answer of held) {
      expect(answer).toMatchObject({ ok: true, status: 'pending_approval', ditahan_oleh: 'tahan_sesudah_tak_pasti' });
      expect(await decide(answer.approvalId)).toMatchObject({ ok: false, status: 403, details: { code: 'APPROVAL_HUMAN_ONLY' } });
      const notice = await noticeOf(answer.approvalId);
      expect(notice).toContain(WARNING);
      expect(translateMessage(notice, 'en')).toMatch(/^The outcome of an earlier AIRA call .* requests: /s);
    }
    expect([await posted(4_000), await posted(4_001), await posted(4_002), await posted(4_003)]).toEqual([1, 1, 0, 0]);
  }), 120_000);

  it('tahan_sesudah_tak_pasti: a call whose log row was never finished shows as uncertain, so a person can close it', withBooks(async ({ tx, admin, token, entry, posted }) => {
    await turn(admin, 'tahan_sesudah_tak_pasti', true);
    const call = async (amount: number) => (await mcp.call(token, 'je_create', entry(amount))).body;
    expect(await call(5_000)).toMatchObject({ ok: true, status: 201 });
    const { id, createdAt } = await tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'je_create' } });
    const inflightSince = (ms: number) => tx.mcpCallLog.update({ where: { id }, data: { decision: 'inflight', createdAt: new Date(createdAt.getTime() - ms) } });
    const inHistory = async () => (await mcp.api(admin, 'GET', '/ai/mcp/calls?decision=uncertain')).body.data.map((r: { id: string }) => r.id);

    await inflightSince(30_000); // it may still run
    expect(await call(5_001)).toMatchObject({ ok: true, status: 201 });
    expect(await inHistory()).toEqual([]);

    await inflightSince(10 * 60_000);
    expect(await call(5_002)).toMatchObject({ status: 'pending_approval', ditahan_oleh: 'tahan_sesudah_tak_pasti' });
    expect(await inHistory()).toEqual([id]);
    expect(await mcp.api(admin, 'POST', `/ai/mcp/calls/${id}/resolve`, { outcome: 'sudah_tercatat' })).toMatchObject({ status: 200 });
    expect(await call(5_003)).toMatchObject({ ok: true, status: 201 });
    expect([await posted(5_000), await posted(5_002), await posted(5_003)]).toEqual([1, 0, 1]);
  }), 90_000);
});

d('AIRA guard options: the table cannot be read', () => {
  it('no table yet: everything is off and /mcp serves as before', async () => {
    // What Prisma really answers: the table is renamed in a transaction of its own that is rolled back.
    let missing: unknown;
    let seen: unknown;
    await state.real!.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE aira_switches RENAME TO it_13c0_aira_switches');
      seen = await readAiraSwitches({ airaSwitch: { findMany: (args: never) => tx.airaSwitch.findMany(args).catch((err: unknown) => { missing = err; throw err; }) } } as never);
      throw new Error('rollback');
    }).catch(() => undefined);
    expect(seen).toEqual({ on: new Set(), readable: true });

    await withBooks(async ({ admin, token, entry, posted }) => {
      state.blockError = missing as Error;
      state.block = 'airaSwitch';
      expect((await mcp.call(token, 'je_create', entry(3_000))).body).toMatchObject({ ok: true, status: 201 });
      expect((await mcp.api(admin, 'GET', '/ai/mcp/switches')).body.data).toMatchObject([...OPTIONS.map(() => ({ enabled: false })), ...FEATURES_OFF]);
      state.block = null;
      expect(await posted(3_000)).toBe(1);
    })();
  }, 90_000);

  it('any other read error: reads work, a write answers "try again" and nothing runs', withBooks(async ({ tx, token, entry, posted }) => {
    state.block = 'airaSwitch';
    expect((await mcp.call(token, 'je_list')).body).toMatchObject({ ok: true, status: 200 });
    for (const [name, args] of [['je_create', { ...entry(3_001), idempotencyKey: 'g-1' }], ['pratinjau_tool', { tool: 'je_create', args: entry(3_001) }]] as const) {
      expect((await mcp.call(token, name, args)).body, name).toMatchObject({ ok: false, error: expect.stringContaining('Coba lagi') });
    }
    expect(await tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'je_create' } })).toMatchObject({ decision: 'error', httpStatus: 503, error: 'guards_unreadable' });
    state.block = null;
    expect(await posted(3_001)).toBe(0);
    expect((await mcp.call(token, 'je_create', { ...entry(3_001), idempotencyKey: 'g-1' })).body).toMatchObject({ ok: true, status: 201 });
  }), 90_000);
});
