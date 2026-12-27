/** Owner decision UI/UX 32: stock_opname_draft fills in count drafts; posting and the counts stay with stock_opname. */
import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

const { rights } = vi.hoisted(() => {
  // utils/auth stops the process without it.
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
  return { rights: { counter: { stock_opname_draft: 'edit' }, clerk: { stock_opname: 'edit' }, reader: { stock_opname: 'view' }, none: {} } as Record<string, Record<string, string>> };
});
vi.mock('../../services/permissionService', () => ({
  can: async (role: string, module: string, action: string) => (action === 'view' ? !!rights[role][module] : rights[role][module] === 'edit'),
  hasCap: async () => false,
  isSuperAdminRole: async () => false,
}));
vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { stockOpnameGate } from '../stockOpnameGate';
import { roleMayCall } from '../../mcp/toolAccess';
import { getTool } from '../../ai/registry';
import { DEFAULT_MATRIX } from '../../constants/modules';
import type { AuthRequest } from '../../middleware/auth';

async function passes(role: string, method: string, path: string): Promise<boolean> {
  let passed = false;
  const res = { status() { return this; }, json() { return this; } } as unknown as Response;
  await stockOpnameGate({ method, path, user: { userId: 'u', role } } as unknown as AuthRequest, res, () => { passed = true; });
  return passed;
}

const DRAFT_CALLS: [string, string][] = [
  ['GET', '/drafts'], ['POST', '/drafts'], ['GET', '/drafts/d1'], ['PATCH', '/drafts/d1'], ['POST', '/drafts/d1/recheck'], ['DELETE', '/drafts/d1'], ['GET', '/system-stock'],
];
const COUNT_CALLS: [string, string][] = [
  ['GET', '/'], ['GET', '/o1'], ['POST', '/'], ['PUT', '/o1/cancel'], ['POST', '/drafts/d1/post'], ['POST', '/Drafts/d1/POST/'], ['GET', '/draftsx'],
];

describe('gate of /api/stock-opname', () => {
  it.each(DRAFT_CALLS)('%s %s: open to the draft right', async (method, path) => {
    expect([await passes('counter', method, path), await passes('clerk', method, path), await passes('none', method, path)]).toEqual([true, true, false]);
    expect(await passes('reader', method, path)).toBe(method === 'GET');
  });
  it.each(COUNT_CALLS)('%s %s: only with stock_opname', async (method, path) => {
    expect([await passes('counter', method, path), await passes('clerk', method, path)]).toEqual([false, true]);
  });

  it('AIRA tools follow the same line, and Staf Produksi has the draft right by default', async () => {
    const may = async (role: string) => Promise.all(
      ['opn_draft_list', 'opn_draft_create', 'opn_draft_update', 'opn_draft_recheck', 'opn_draft_discard', 'opn_system_stock', 'opn_draft_post', 'opn_create', 'opn_list', 'opn_cancel']
        .map((name) => roleMayCall(role, getTool(name) as Parameters<typeof roleMayCall>[1])),
    );
    expect(await may('counter')).toEqual([true, true, true, true, true, true, false, false, false, false]);
    expect(await may('clerk')).toEqual([true, true, true, true, true, true, true, true, true, false]);
    expect(DEFAULT_MATRIX.StaffProduksi).toMatchObject({ stock_opname_draft: 'edit' });
    expect(DEFAULT_MATRIX.StaffProduksi.stock_opname).toBeUndefined();
  });
});
