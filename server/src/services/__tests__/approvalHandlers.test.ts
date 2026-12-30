import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { APPROVAL_HANDLERS } from '../approvalHandlers';
import { GATED_DOCUMENT_TYPES, queueApproval } from '../approvalGate';

describe('approval types of step 12', () => {
  it('have a handler, and every handler belongs to a gated type', () => {
    expect(Object.keys(APPROVAL_HANDLERS).sort()).toEqual(['DeliveryOrderCloseRemainder', 'StockOpname']);
    expect(Object.keys(APPROVAL_HANDLERS).filter((t) => !(GATED_DOCUMENT_TYPES as readonly string[]).includes(t))).toEqual([]);
  });
});

describe('queueApproval', () => {
  const queue = async (over: object) => {
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => args.data);
    const tx = {
      approvalRequest: { create, count: async () => 0 },
      approvalRule: { findFirst: async ({ where }: { where: { documentType: string } }) => ({ requiredRole: `role of ${where.documentType}` }) },
    };
    return queueApproval(tx as never, { documentType: 'ProductionRun', payload: {}, amount: 1000, requestedBy: 'u1', ...over });
  };

  it('takes the role from the rules of the document type', async () => {
    expect(await queue({})).toMatchObject({ requiredRole: 'role of ProductionRun', documentId: null, amount: 1000 });
  });

  it('takes it from `rule` when the caller names one, and keeps the document it changes', async () => {
    expect(await queue({ rule: { type: 'ProductionRunHpp', amount: 5 }, documentId: 'd1' }))
      .toMatchObject({ requiredRole: 'role of ProductionRunHpp', documentId: 'd1', amount: 1000, documentType: 'ProductionRun' });
  });
});
