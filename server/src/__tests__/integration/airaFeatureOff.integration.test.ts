/**
 * "Off means off" (plan step 13 §2.9, PR-13.W0): the switches of the three risky features and the AIRA
 * kill switch. M1, M6-M9 here, M11 in services/__tests__/airaSwitches.test.ts, the rows of one feature
 * in helpers/airaFeatureMatrix.ts. No feature ships installed yet, so tests mark them installed where needed.
 * M9 runs the real restore and data reset on a scratch database. No fiscal year is created.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null, blockError: undefined as Error | undefined }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { prisma } from '../../lib/prisma';
import { translateMessage } from '../../i18n/translateMessage';
import dummyDataRouter from '../../routes/settings/dummyData';
import { AIRA_FEATURES, type AiraFeatureKey } from '../../services/airaFeatures';
import { setAiraOn } from '../../services/airaKillSwitch';
import { endHold, startHold } from '../../services/airaRestoreHold';
import { assertAiraFeatureOn, isAiraFeatureOn, readAiraSwitches } from '../../services/airaSwitches';
import { createBackup, restoreBackup } from '../../services/backupService';
import { invalidatePermissionCache } from '../../services/permissionService';
import { FEATURE_MATRIX } from '../helpers/airaFeatureMatrix';
import { McpHarness, airaAdmin, inRollback, mcpToken, type Person } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { psql, scratchDatabase, scratchSupport } from '../helpers/scratchDatabase';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const FEATURES = Object.keys(AIRA_FEATURES) as AiraFeatureKey[];
const REASON = 'Uji sakelar fitur';
const AUDIT = 'AIRA_SWITCH_CHANGED';
const mcp = new McpHarness();
const shipped = structuredClone(Object.fromEntries(FEATURES.map((key) => [key, AIRA_FEATURES[key].installed])));

beforeAll(async () => { if (process.env.DATABASE_URL) await mcp.start(); });
afterAll(async () => { if (process.env.DATABASE_URL) await mcp.stop(); });
beforeEach(() => {
  vi.stubEnv('PUBLIC_BASE_URL', 'https://erp.example.test');
  vi.stubEnv('APP_BASE_URL', '');
  vi.stubEnv('MCP_SECRET_KEY', 'uji-kunci-rahasia-0123456789');
});
afterEach(() => {
  for (const key of FEATURES) AIRA_FEATURES[key].installed = shipped[key];
  state.block = null;
  vi.unstubAllEnvs();
});

const install = () => { for (const key of FEATURES) AIRA_FEATURES[key].installed = true; };
const put = (as: Person, key: string, body: unknown, via?: 'mcp') => mcp.api(as, 'PUT', `/ai/mcp/switches/${key}`, body, { via });
async function turn(admin: Person, key: string, enabled: boolean) {
  const { status, body } = await put(admin, key, { enabled, reason: REASON });
  expect(status, JSON.stringify(body)).toBe(200);
}
/** What opening_tools needs, on the fiscal years the database has. */
async function cutover(tx: Tx): Promise<Date> {
  const year = await tx.fiscalYear.findFirstOrThrow({ where: { isClosed: false }, orderBy: { startDate: 'asc' } });
  const day = new Date(`${year.startDate.toISOString().slice(0, 10)}T00:00:00.000Z`);
  await tx.companySettings.upsert({ where: { slug: 'default' }, update: { cutoverDate: day }, create: { slug: 'default', companyName: 'Uji', cutoverDate: day } });
  await tx.periodLock.update({ where: { id: 1 }, data: { lockDate: null } });
  return day;
}

d('features ship off', () => {
  it('M1: every feature is listed as off and not installed, cannot be switched on, and a leftover row opens nothing', () => inRollback(state, async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    expect(shipped).toEqual({ direct_limits: false, cloud_oauth: false, opening_tools: false });
    const { data } = (await mcp.api(admin, 'GET', '/ai/mcp/switches')).body;
    expect(data.filter((r: { kind: string }) => r.kind === 'fitur')).toEqual(FEATURES.map((key) => ({
      key, kind: 'fitur', enabled: false, reason: null, changedAt: null, changedByName: null, missing: ['belum_terpasang'],
    })));
    for (const key of FEATURES) {
      expect(await put(admin, key, { enabled: true, reason: REASON })).toMatchObject({ status: 409, body: { code: 'AIRA_FEATURE_UNAVAILABLE', error: expect.stringContaining('belum terpasang') } });
    }
    expect(await tx.airaSwitch.count()).toBe(0);
    await tx.airaSwitch.create({ data: { key: 'cloud_oauth', kind: 'fitur', enabled: true } });
    expect(await isAiraFeatureOn('cloud_oauth')).toBe(false);
    await expect(assertAiraFeatureOn('cloud_oauth')).rejects.toMatchObject({ status: 403, code: 'AIRA_FEATURE_DISABLED' });
    await turn(admin, 'cloud_oauth', false);
  }), 60_000);

  it('asks for what the feature needs, and names everything that is missing', () => inRollback(state, async (tx) => {
    install();
    const admin = await airaAdmin(tx, 'direct');
    const refused = async (key: AiraFeatureKey) => {
      const { status, body } = await put(admin, key, { enabled: true, reason: REASON });
      expect({ status, code: body.code }, JSON.stringify(body)).toEqual({ status: 409, code: 'AIRA_FEATURE_UNAVAILABLE' });
      expect(await isAiraFeatureOn(key)).toBe(false);
      return body.error as string;
    };
    vi.stubEnv('PUBLIC_BASE_URL', '');
    vi.stubEnv('APP_BASE_URL', 'http://erp.example.test');
    vi.stubEnv('MCP_SECRET_KEY', '');
    const cloud = await refused('cloud_oauth');
    expect(cloud).toMatch(/alamat publik https.*; MCP_SECRET_KEY/);
    expect(translateMessage(cloud, 'en')).toBe('This feature cannot be turned on yet. Missing: the public https address is not set (PUBLIC_BASE_URL); MCP_SECRET_KEY is not set.');
    vi.stubEnv('MCP_SECRET_KEY', 'uji-kunci-rahasia-0123456789');
    vi.stubEnv('APP_BASE_URL', 'https://erp.example.test');
    await turn(admin, 'cloud_oauth', true);

    const day = await cutover(tx);
    await tx.periodLock.update({ where: { id: 1 }, data: { lockDate: day } });
    await tx.fiscalYear.updateMany({ data: { isClosed: true } });
    expect(await refused('opening_tools')).toMatch(/tahun buku .* tidak terbuka; bulan .* sudah dikunci/);
    await tx.companySettings.update({ where: { slug: 'default' }, data: { cutoverDate: null } });
    expect(await refused('opening_tools')).toContain('belum ada tanggal saldo awal');
    await tx.fiscalYear.updateMany({ data: { isClosed: false } });
    await cutover(tx);
    await turn(admin, 'opening_tools', true);
    expect([...(await readAiraSwitches(tx)).on].sort()).toEqual(['cloud_oauth', 'opening_tools']);

    // Switching off asks for nothing.
    vi.stubEnv('APP_BASE_URL', '');
    await tx.fiscalYear.updateMany({ data: { isClosed: true } });
    for (const key of ['cloud_oauth', 'opening_tools']) await turn(admin, key, false);
    expect((await readAiraSwitches(tx)).on.size).toBe(0);
  }), 60_000);

  // The rows of one feature: never switched on, and again after on and off.
  const probes = FEATURES.flatMap((key) => FEATURE_MATRIX[key].probes.flatMap((probe) => [false, true].map((toggled) => ({ key, probe, toggled, label: `${probe.row} ${key}: ${probe.name}${toggled ? ' (after on and off)' : ''}` }))));
  it.each(probes)('$label', ({ key, probe, toggled }) => inRollback(state, async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    if (toggled) {
      install();
      if (key === 'opening_tools') await cutover(tx);
      for (const enabled of [true, false]) await turn(admin, key, enabled);
    }
    await probe.check({ tx, mcp, admin, token: await mcpToken(admin) });
  }), 90_000);
});

d('who switches a feature, and what is kept', () => {
  it('M6: refuses everyone but an active super-admin in their own session, and a change without a reason', () => inRollback(state, async (tx) => {
    install();
    const [admin, demoted] = [await airaAdmin(tx, 'direct'), await airaAdmin(tx, 'direct')];
    const accountant = await createCapUser(tx, [], { perms: { settings: 'edit' } });
    const manager = await createCapUser(tx, ['rbac.manage'], { perms: { settings: 'edit' } });
    await tx.user.update({ where: { id: demoted.userId }, data: { role: manager.role } });
    for (const enabled of [true, false]) {
      const change = { enabled, reason: REASON };
      expect((await put(accountant, 'direct_limits', change)).status).toBe(403);
      for (const [who, via] of [[manager], [admin, 'mcp'], [demoted]] as [Person, 'mcp'?][]) {
        expect(await put(who, 'direct_limits', change, via)).toMatchObject({ status: 403, body: { code: 'AIRA_SWITCH_ADMIN_ONLY' } });
      }
      expect(await put(admin, 'direct_limits', { enabled, reason: 'pendek' })).toMatchObject({ status: 400, body: { code: 'AIRA_SWITCH_REASON_REQUIRED' } });
      expect(await tx.airaSwitch.count({ where: { enabled: true } })).toBe(enabled ? 0 : 1);
      expect(await tx.auditLog.count({ where: { action: AUDIT, userId: { in: [admin, demoted, accountant, manager].map((p) => p.userId) } } })).toBe(enabled ? 0 : 1);
      if (enabled) await turn(admin, 'direct_limits', true);
    }
  }), 60_000);

  it('M7: on and off leave two audit rows, empty what was granted both times, and tell every super-admin about "on"', () => inRollback(state, async (tx) => {
    install();
    const clear = vi.fn(async () => undefined);
    AIRA_FEATURES.direct_limits.clear = clear;
    try {
      const [admin, colleague] = [await airaAdmin(tx, 'direct'), await airaAdmin(tx, 'read')];
      const outsider = await createCapUser(tx, ['rbac.manage'], { perms: { settings: 'edit' } });
      for (const enabled of [true, false]) {
        await turn(admin, 'direct_limits', enabled);
        expect(await isAiraFeatureOn('direct_limits')).toBe(enabled);
      }
      const rows = await tx.auditLog.findMany({ where: { action: AUDIT, userId: admin.userId }, orderBy: { createdAt: 'asc' } });
      expect(rows.map((r) => [r.entityId, r.oldValues, r.newValues])).toEqual([true, false].map((to) => ['direct_limits', { enabled: !to }, { enabled: to, reason: REASON }]));
      expect(clear).toHaveBeenCalledTimes(2);
      const told = await tx.notification.findMany({ where: { userId: { in: [admin, colleague, outsider].map((p) => p.userId) }, title: 'Fitur AIRA dinyalakan' } });
      expect(told.map((n) => n.userId).sort()).toEqual([admin.userId, colleague.userId].sort());
      expect(translateMessage(told[0].message, 'en')).toMatch(/ turned on "Direct posting below an amount limit"\. Reason: /);
    } finally {
      delete AIRA_FEATURES.direct_limits.clear;
    }
  }), 60_000);

  it.each(['audit', 'clear'])('M7: when the %s step fails, switching on is refused and switching off still happens', (step) => inRollback(state, async (tx) => {
    install();
    const admin = await airaAdmin(tx, 'direct');
    await turn(admin, 'direct_limits', true);
    if (step === 'audit') await tx.$executeRawUnsafe(`ALTER TABLE audit_trail ADD CONSTRAINT it_13w0_no_switch_audit CHECK (action <> '${AUDIT}') NOT VALID`);
    else AIRA_FEATURES.direct_limits.clear = () => tx.$executeRawUnsafe('SELECT it_13w0_tidak_ada()');
    try {
      await turn(admin, 'direct_limits', false);
      expect((await put(admin, 'direct_limits', { enabled: true, reason: REASON })).status).toBe(500);
      expect(await isAiraFeatureOn('direct_limits')).toBe(false);
    } finally {
      delete AIRA_FEATURES.direct_limits.clear;
    }
  }), 60_000);

  it('M8: a table that is missing or cannot be read means off', () => inRollback(state, async (tx) => {
    install();
    const admin = await airaAdmin(tx, 'direct');
    await turn(admin, 'direct_limits', true);
    state.block = 'airaSwitch';
    for (const [error, readable] of [[Object.assign(new Error('no table'), { code: 'P2021' }), true], [new Error('timeout'), false]] as const) {
      state.blockError = error;
      const { on, readable: seen } = await readAiraSwitches(prisma);
      expect([on.size, seen]).toEqual([0, readable]);
      expect(await isAiraFeatureOn('direct_limits')).toBe(false);
    }
    state.block = null;
    expect(await isAiraFeatureOn('direct_limits')).toBe(true);
  }), 60_000);

  it('M9: while a restore runs every feature reads as off and the guards from before it count', () => inRollback(state, async (tx) => {
    install();
    const admin = await airaAdmin(tx, 'direct');
    await turn(admin, 'direct_limits', true);
    await turn(admin, 'wajib_kunci', true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aira-hold-'));
    startHold({ guards: await tx.airaSwitch.findMany({ where: { kind: 'pengaman' } }), tokens: [], airaOff: false }, path.join(dir, 'uji.json'));
    try {
      await tx.airaSwitch.deleteMany({ where: { key: 'wajib_kunci' } });
      expect([...(await readAiraSwitches(tx)).on]).toEqual(['wajib_kunci']);
      expect(await put(admin, 'opening_tools', { enabled: true, reason: REASON })).toMatchObject({ status: 409, body: { code: 'AIRA_FEATURE_UNAVAILABLE', error: expect.stringContaining('mulai ulang aplikasi') } });
    } finally {
      endHold();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect([...(await readAiraSwitches(tx)).on]).toEqual(['direct_limits']);
  }), 60_000);
});

d('kill switch', () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

  it('two rows of an older version: the newest one counts, and a change writes both', () => inRollback(state, async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    await tx.aiSetting.deleteMany();
    const at = (minute: number) => new Date(Date.UTC(2020, 0, 1, 0, minute));
    await tx.aiSetting.create({ data: { agenticEnabled: false, updatedAt: at(1) } });
    await tx.aiSetting.create({ data: { agenticEnabled: true, updatedAt: at(3) } });
    await tx.aiSetting.create({ data: { agenticEnabled: false, updatedAt: at(2) } });
    expect((await mcp.rpc(token, ping)).status).toBe(200);
    expect((await mcp.api(admin, 'GET', '/ai/mcp/status')).body.enabled).toBe(true);

    for (const [enabled, status] of [[false, 503], [true, 200]] as const) {
      expect((await mcp.api(admin, 'PUT', '/ai/mcp/status', { agenticEnabled: enabled })).body).toEqual({ enabled });
      expect(await tx.aiSetting.groupBy({ by: ['agenticEnabled'], _count: true })).toEqual([{ agenticEnabled: enabled, _count: 3 }]);
      expect((await mcp.rpc(token, ping)).status).toBe(status);
    }
  }), 60_000);

  it('race on separate connections: requests that find the table empty make one row, and "off" stops /mcp', async () => {
    const db = state.real!;
    const before = await db.aiSetting.findMany();
    const admin = await airaAdmin(db as unknown as Tx, 'read');
    const token = await mcpToken(admin);
    try {
      await db.aiSetting.deleteMany();
      await Promise.all([setAiraOn(true), setAiraOn(true), ...[0, 1].map(() => mcp.api(admin, 'GET', '/ai/mcp/status'))]);
      expect(await db.aiSetting.count()).toBe(1);
      expect((await mcp.rpc(token, ping)).status).toBe(200);
      await setAiraOn(false);
      expect((await mcp.rpc(token, ping)).status).toBe(503);
    } finally {
      await db.aiSetting.deleteMany();
      await db.aiSetting.createMany({ data: before });
      await db.mcpToken.delete({ where: { id: token.id } });
      await db.user.delete({ where: { id: admin.userId } });
      await db.role.delete({ where: { key: admin.role } });
      invalidatePermissionCache();
    }
  }, 60_000);
});

const support = scratchSupport('airaFeatureOff.integration');
describe.skipIf(!support.createDb)('M9: restore and data reset, on a scratch database', () => {
  const scratch = scratchDatabase('entaris_feature_probe');
  let dir: string;
  let pool: Pool;
  let db: PrismaClient;
  const file = (b: { filename: string }) => path.join(dir, b.filename);
  const target = { databaseUrl: scratch.url };
  const rows = () => db.airaSwitch.findMany({ orderBy: { key: 'asc' }, select: { key: true, enabled: true, reason: true } });
  /** What a restored or older database may hold; written past the service on purpose. */
  const set = (key: string, enabled: boolean, reason: string) => {
    const data = { kind: key in AIRA_FEATURES ? 'fitur' : 'pengaman', enabled, reason };
    return db.airaSwitch.upsert({ where: { key }, create: { key, ...data }, update: data });
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aira-feature-'));
    process.env.BACKUP_DIR = dir;
    const dump = await createBackup('backup');
    scratch.create();
    await restoreBackup(file(dump), target);
    pool = new Pool({ connectionString: scratch.url });
    db = new PrismaClient({ adapter: new PrismaPg(pool as any) });
    await db.airaSwitch.deleteMany();
  }, 180_000);
  beforeEach(() => vi.stubEnv('BACKUP_DIR', dir));
  afterAll(async () => {
    delete process.env.BACKUP_DIR;
    await db?.$disconnect();
    await pool?.end();
    scratch.drop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('restore: features off, guards from before it and from the file on, a revoked token stays revoked', async () => {
    const token = await db.mcpToken.create({ data: { name: 'it-13w0', prefix: 'it', tokenHash: 'it-13w0', signingSecretEnc: '-', createdById: 'it' } });
    const other = await db.mcpToken.create({ data: { name: 'it-13w0-b', prefix: 'it', tokenHash: 'it-13w0-b', signingSecretEnc: '-', createdById: 'it' } });
    await set('direct_limits', true, 'di berkas');
    await set('tahan_sesudah_tak_pasti', true, 'di berkas');
    await set('wajib_kunci', false, 'di berkas');
    const backup = await createBackup('backup', target);

    const revokedAt = new Date('2026-12-01T03:00:00Z');
    await db.mcpToken.update({ where: { id: token.id }, data: { revokedAt } });
    await set('tahan_sesudah_tak_pasti', false, 'sesudahnya');
    await set('wajib_kunci', true, 'sesudahnya');
    await set('cloud_oauth', true, 'sesudahnya');
    await restoreBackup(file(backup), target);

    expect(await rows()).toEqual([{ key: 'tahan_sesudah_tak_pasti', enabled: true, reason: 'di berkas' }, { key: 'wajib_kunci', enabled: true, reason: 'sesudahnya' }]);
    expect((await db.mcpToken.findUniqueOrThrow({ where: { id: token.id } })).revokedAt).toEqual(revokedAt);
    expect((await db.mcpToken.findUniqueOrThrow({ where: { id: other.id } })).revokedAt).toBeNull();
  }, 180_000);

  it('M1: a backup from before the table: the table is there afterwards, without a row', async () => {
    psql(scratch.url, 'DROP TABLE aira_switches');
    const old = await createBackup('backup', target);
    await restoreBackup(file(old), target);
    expect(psql(scratch.url, 'SELECT count(*) FROM aira_switches')).toBe('0');
  }, 180_000);

  it('data reset: feature rows are gone, a guard that is on stays on', async () => {
    await db.airaSwitch.deleteMany();
    await set('opening_tools', true, 'sebelum reset');
    await set('wajib_kunci', true, 'sebelum reset');
    const real = state.real;
    state.real = db;
    vi.stubEnv('DATABASE_URL', scratch.url);
    invalidatePermissionCache();
    try {
      const actor = await createCapUser(db as unknown as Tx, [], { superAdmin: true });
      expect(await callRoute(dummyDataRouter, 'post', '/reset-data', { body: { confirmation: 'RESET' }, ...actor })).toMatchObject({ status: 200 });
      expect(await rows()).toEqual([{ key: 'wajib_kunci', enabled: true, reason: 'sebelum reset' }]);
    } finally {
      state.real = real;
      invalidatePermissionCache();
    }
  }, 180_000);
});
