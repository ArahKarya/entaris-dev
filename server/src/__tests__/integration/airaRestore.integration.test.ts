/**
 * What a restore must not undo in the AIRA layer (plan step 13 §2.9, §2.11, PR-13.W0): a revoked token,
 * a rotated secret, a lowered token, a stopped AIRA and a guard. Real pg_dump, psql and restoreBackup on
 * a scratch database, with calls over HTTP to /mcp. `hooks.between` runs once psql has committed and
 * before the clean-up, where the restored rows still say otherwise. No fiscal year is created.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
const hooks = vi.hoisted(() => ({ between: null as (() => Promise<void>) | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
vi.mock('../../services/airaRestore', async (original) => {
  const actual = await original<typeof import('../../services/airaRestore')>();
  return {
    ...actual,
    holdAiraSafeguards: async (...args: Parameters<typeof actual.holdAiraSafeguards>) => {
      const safeguards = await actual.holdAiraSafeguards(...args);
      return { ...safeguards, apply: async () => { await hooks.between?.(); return safeguards.apply(); } };
    },
  };
});

import { revokeMcpToken } from '../../mcp/tokenService';
import { setAiraOn } from '../../services/airaKillSwitch';
import { resumeAiraSafeguards } from '../../services/airaRestore';
import { readAiraSwitches } from '../../services/airaSwitches';
import { createBackup, restoreBackup } from '../../services/backupService';
import { invalidatePermissionCache } from '../../services/permissionService';
import { McpHarness, airaAdmin, mcpToken, resetAira, type McpToken, type Person } from '../helpers/mcpHarness';
import { scratchDatabase, scratchSupport } from '../helpers/scratchDatabase';

const support = scratchSupport('airaRestore.integration');
const mcp = new McpHarness();
const REASON = 'Uji pemulihan backup';
const PING = { jsonrpc: '2.0', id: 1, method: 'ping' };

describe.skipIf(!support.createDb)('restore: what an Admin changed in the AIRA layer after the backup', () => {
  const scratch = scratchDatabase('entaris_aira_restore');
  const target = { databaseUrl: scratch.url };
  let dir: string;
  let pool: Pool;
  let db: PrismaClient;
  let shared: PrismaClient | null;
  let admin: Person;

  const backup = async () => path.join(dir, (await createBackup('backup', target)).filename);
  const pending = () => fs.readdirSync(dir).filter((f) => !f.endsWith('.sql.gz'));
  const guards = async () => [...(await readAiraSwitches(db)).on];
  const put = (key: string, enabled: boolean) => mcp.api(admin, 'PUT', `/ai/mcp/switches/${key}`, { enabled, reason: REASON });
  /** What the card on the settings screen says about one option. */
  const listed = async (key: string) => (await mcp.api(admin, 'GET', '/ai/mcp/switches')).body.data.find((r: { key: string }) => r.key === key).enabled;
  const answer = async (token: McpToken) => {
    const { status, body } = await mcp.rpc(token, PING);
    return [status, body.error?.data?.code ?? 'ok'];
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aira-restore-'));
    process.env.BACKUP_DIR = dir;
    process.env.MCP_SECRET_KEY = 'uji-kunci-rahasia-0123456789';
    const dump = await createBackup('backup');
    scratch.create();
    await restoreBackup(path.join(dir, dump.filename), target);
    pool = new Pool({ connectionString: scratch.url });
    db = new PrismaClient({ adapter: new PrismaPg(pool as any) });
    shared = state.real;
    state.real = db;
    invalidatePermissionCache();
    await mcp.start();
    admin = await airaAdmin(db as unknown as Tx, 'direct');
  }, 180_000);
  beforeEach(async () => {
    hooks.between = null;
    await resetAira(db as unknown as Tx);
  });
  afterAll(async () => {
    await mcp.stop();
    if (shared) state.real = shared;
    invalidatePermissionCache();
    delete process.env.BACKUP_DIR;
    delete process.env.MCP_SECRET_KEY;
    await db?.$disconnect();
    await pool?.end();
    scratch.drop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a revoked token is refused, and a rotated secret and a lowered token count, from the moment psql commits', async () => {
    const [revoked, rotated, lowered] = [await mcpToken(admin), await mcpToken(admin), await mcpToken(admin)];
    const file = await backup();
    await revokeMcpToken(revoked.id);
    const signingSecret = (await mcp.api(admin, 'POST', `/ai/mcp/tokens/${rotated.id}/rotate-secret`)).body.signingSecret as string;
    const expiresAt = new Date(Date.now() + 3_600_000);
    await db.mcpToken.update({ where: { id: lowered.id }, data: { defaultActorUserId: null, expiresAt, allUsers: false, allowedUserIds: [admin.userId], maxTier: 'read', allowedToolsets: ['sistem'] } });

    const signedBy = async (secret: string) => (await mcp.rpc({ ...rotated, signingSecret: secret }, PING, { uid: admin.userId, ch: 'panel' })).status;
    const check = async () => {
      expect(await answer(revoked)).toEqual([401, 'token_revoked']);
      expect([await signedBy(rotated.signingSecret), await signedBy(signingSecret)]).toEqual([401, 200]);
      const unsigned = await mcp.rpc(lowered, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
      expect([unsigned.status, unsigned.body.error?.data?.code]).toEqual([401, 'actor_required']);
      const { body } = await mcp.api(admin, 'GET', '/ai/mcp/tokens');
      expect(body.find((t: { id: string }) => t.id === revoked.id).status).toBe('revoked');
      expect(body.find((t: { id: string }) => t.id === lowered.id)).toMatchObject({ allUsers: false, maxTier: 'read' });
    };
    hooks.between = async () => {
      expect((await db.mcpToken.findUniqueOrThrow({ where: { id: revoked.id } })).revokedAt).toBeNull(); // what the file says
      await check();
    };
    expect(await restoreBackup(file, target)).toMatchObject({ airaOff: false });
    await check();
    expect(await db.mcpToken.findUniqueOrThrow({ where: { id: lowered.id } })).toMatchObject({
      defaultActorUserId: null, expiresAt, allUsers: false, allowedUserIds: [admin.userId], maxTier: 'read', allowedToolsets: ['sistem'],
    });
    expect(await answer(rotated)).toEqual([200, 'ok']);
    expect(pending()).toEqual([]);
  }, 180_000);

  it('an AIRA that an Admin stopped stays stopped, and only a person turns it on again', async () => {
    const token = await mcpToken(admin);
    const file = await backup();
    await setAiraOn(false);
    hooks.between = async () => {
      expect(await db.aiSetting.count({ where: { agenticEnabled: true } })).toBeGreaterThan(0);
      expect(await answer(token)).toEqual([503, 'agentic_disabled']);
      expect((await mcp.api(admin, 'GET', '/ai/mcp/status')).body.enabled).toBe(false);
    };
    expect(await restoreBackup(file, target)).toMatchObject({ airaOff: true });
    expect(await answer(token)).toEqual([503, 'agentic_disabled']);
    expect(await db.aiSetting.count({ where: { agenticEnabled: true } })).toBe(0);
    expect((await mcp.api(admin, 'PUT', '/ai/mcp/status', { agenticEnabled: true })).body).toEqual({ enabled: true });
    expect(await answer(token)).toEqual([200, 'ok']);
  }, 180_000);

  it('a clean-up that fails: all of it still holds, a choice made meanwhile wins, and the next start writes it', async () => {
    const [revoked, used] = [await mcpToken(admin), await mcpToken(admin)];
    const file = await backup();
    await revokeMcpToken(revoked.id);
    for (const key of ['wajib_kunci', 'tahan_sesudah_tak_pasti']) expect((await put(key, true)).status).toBe(200);
    await setAiraOn(false);
    hooks.between = async () => { throw new Error('koneksi putus'); };
    await expect(restoreBackup(file, target)).rejects.toMatchObject({ code: 'RESTORE_CLEANUP_FAILED' });

    expect(await db.airaSwitch.count({ where: { enabled: true } })).toBe(0); // what the file says
    expect((await guards()).sort()).toEqual(['tahan_sesudah_tak_pasti', 'wajib_kunci']);
    expect([await listed('wajib_kunci'), await listed('tahan_sesudah_tak_pasti')]).toEqual([true, true]);
    expect(await answer(revoked)).toEqual([401, 'token_revoked']);
    expect(await answer(used)).toEqual([503, 'agentic_disabled']);

    // The table says off already, and still the choice counts from the next call.
    expect((await put('wajib_kunci', false)).status).toBe(200);
    expect([await listed('wajib_kunci'), await guards()]).toEqual([false, ['tahan_sesudah_tak_pasti']]);
    await setAiraOn(true);
    expect(await answer(used)).toEqual([200, 'ok']);

    vi.stubEnv('DATABASE_URL', scratch.url);
    try {
      expect(pending()).toHaveLength(1);
      await resumeAiraSafeguards(dir);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(pending()).toEqual([]);
    expect((await db.mcpToken.findUniqueOrThrow({ where: { id: revoked.id } })).revokedAt).not.toBeNull();
    expect((await db.airaSwitch.findMany({ where: { enabled: true } })).map((r) => r.key)).toEqual(['tahan_sesudah_tak_pasti']);
    expect([await answer(revoked), await answer(used)]).toEqual([[401, 'token_revoked'], [200, 'ok']]);
  }, 180_000);

  it('the safety backup restored after a failed clean-up does not bring the older state back', async () => {
    const [revoked, rotated] = [await mcpToken(admin), await mcpToken(admin)];
    const file = await backup();
    await revokeMcpToken(revoked.id);
    const signingSecret = (await mcp.api(admin, 'POST', `/ai/mcp/tokens/${rotated.id}/rotate-secret`)).body.signingSecret as string;
    hooks.between = async () => { throw new Error('koneksi putus'); };
    const { safetyBackup } = await restoreBackup(file, target).then(() => { throw new Error('harus gagal'); }, (e: { safetyBackup: string }) => e);
    hooks.between = null;
    await restoreBackup(path.join(dir, safetyBackup), target);
    expect(await answer(revoked)).toEqual([401, 'token_revoked']);
    expect((await mcp.rpc({ ...rotated, signingSecret }, PING, { uid: admin.userId, ch: 'panel' })).status).toBe(200);
    expect(pending()).toEqual([]);
  }, 180_000);
});
