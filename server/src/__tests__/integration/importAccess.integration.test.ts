/**
 * Who may import data (UI/UX 30, owner decision): only a role with isSuperAdmin, whatever module rights another
 * role holds, on the file routes, on POST /fixed-assets/import and for AIRA's fa_import.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import fixedAssetsRouter from '../../routes/fixedAssets';
import { requireImportRight, type AuthRequest } from '../../middleware/auth';
import { roleMayCall } from '../../mcp/toolAccess';
import { getTool } from '../../ai/registry';
import { translateMessage } from '../../i18n/translateMessage';
import { inRollback } from '../helpers/mcpHarness';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const MESSAGE = 'Hanya super-admin yang dapat mengimpor data.';

async function gate(user: AuthRequest['user']) {
  const sent = { status: 200, body: undefined as unknown, passed: false };
  const res = { status(code: number) { sent.status = code; return this; }, json(body: unknown) { sent.body = body; return this; } } as unknown as Response;
  await requireImportRight({ user, method: 'GET' } as AuthRequest, res, () => { sent.passed = true; });
  return sent;
}

d('import access', () => {
  it('refuses every role but a super-admin, on the file routes, the asset list and the AIRA tool', () => inRollback(state, async (tx) => {
    const clerk = await createCapUser(tx, ['journal.control', 'doc.cancel'], {
      perms: { settings: 'edit', fixed_assets: 'edit', parties: 'edit', journal: 'edit', coa: 'edit', inventory: 'edit' },
    });
    const boss = await createCapUser(tx, [], { superAdmin: true });
    const refused = { status: 403, body: { error: MESSAGE, code: 'IMPORT_SUPER_ADMIN_ONLY' } };

    expect(await gate({ ...clerk } as AuthRequest['user'])).toMatchObject({ ...refused, passed: false });
    expect(await gate({ ...boss } as AuthRequest['user'])).toMatchObject({ passed: true });
    expect(await callRoute(fixedAssetsRouter, 'post', '/import', { ...clerk, body: {} })).toMatchObject(refused);
    expect(await callRoute(fixedAssetsRouter, 'post', '/import', { ...boss, body: {} })).toMatchObject({ status: 400 });

    const tool = getTool('fa_import')! as Parameters<typeof roleMayCall>[1];
    expect(await roleMayCall(clerk.role, tool)).toBe(false);
    expect(await roleMayCall(boss.role, tool)).toBe(true);
    expect(await roleMayCall(clerk.role, getTool('fa_create')! as typeof tool)).toBe(true);
    expect(translateMessage(MESSAGE, 'en')).toBe('Only a super-admin can import data.');
  }), 60_000);
});
