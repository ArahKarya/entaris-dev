import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });
vi.mock('../../lib/prisma', () => ({ prisma: { aiToolConfig: { findMany: async () => { throw new Error('no database'); } } } }));

import { getTool } from '../../ai/registry';
import type { Resent } from '../resentCalls';
import { FLOWS, nextStepsFor, suggestedSteps, type NextStep } from '../nextSteps';

const actor = { id: 'u1', role: 'Accountant', airaTier: 'standard' as const, groupFloor: false };
const after = (tool: string, answer: Record<string, unknown>, args = {}): NextStep[] => suggestedSteps({ actor, tool, args, answer: { ok: true, ...answer } });
const tools = (steps: NextStep[]) => steps.map((s) => s.tool);
/** The step names a tool that exists, and only arguments that tool takes. */
function expectReal(steps: NextStep[]): void {
  for (const s of steps) {
    const tool = getTool(s.tool);
    expect(tool?.enabled, s.tool).toBe(true);
    expect(tool!.params!.map((p) => p.name), s.tool).toEqual(expect.arrayContaining(Object.keys(s.args)));
  }
}

describe('suggestedSteps', () => {
  it.each(Object.keys(FLOWS))('%s goes on to real tools with real arguments', (name) => {
    expect(getTool(name), name).toBeDefined();
    for (const status of ['Draft', 'Submitted']) {
      const steps = after(name, { status: 201, data: { id: 'd1', partyId: 'p1', status } });
      expect(steps.length).toBeGreaterThan(0);
      expectReal(steps);
    }
  });

  it('a draft PO is submitted; one that is ordered is received; one that waits is looked up', () => {
    expect(tools(after('po_create', { data: { id: 'd1', status: 'Draft' } }))).toEqual(['po_submit']);
    expect(after('po_create', { data: { id: 'd1', status: 'Submitted', partyId: null } })[1]).toMatchObject({ tool: 'gr_create', args: { purchaseOrderId: 'd1' } });
    expect(after('prod_draft_get', { data: { id: 'd1', status: 'Posted', approvalRequestId: 'r1' } })).toEqual([]);
    expect(after('po_submit', { data: { id: 'd1', status: 'Draft', approvalRequestId: 'r1' } })).toMatchObject([{ tool: 'appr_request_get', args: { id: 'r1' } }]);
  });

  it.each(['so_generate_do', 'do_create'])('%s is billed from do_pending, where a line has the price and PPh of its order', (tool) => {
    const [look, bill, ...rest] = after(tool, { status: 201, data: { id: 'd1', partyId: 'p1' } });
    expect(rest).toEqual([]);
    expect(look).toMatchObject({ tool: 'do_pending', args: { partyId: 'p1' } });
    for (const word of ['d1', 'deliveryOrderItemId = items[].id', 'pphPct', 'billingShare']) expect(look.untuk).toContain(word);
    expect(bill).toMatchObject({ tool: 'si_create', args: { partyId: 'p1' }, untuk: expect.stringContaining('pphPct') });
  });

  it('D1: the Invoice of a note leaves taxPct out, so a line keeps the rate its order or note states, also for a WAPU Customer', () => {
    const [look, bill] = after('do_create', { status: 201, data: { id: 'd1', partyId: 'p1' } });
    expect(look.untuk).not.toMatch(/taxPct[^.]*billingShare/);
    expect(bill.untuk).toContain('taxPct tidak dikirim');
    expect(bill.untuk).toContain('WAPU');
  });

  it.each(['SAMPLE', 'DONATION', 'REPLACEMENT', 'CONSIGNMENT_RETURN'])('a Surat Jalan of type %s is not billed; a sale is, also in part', (noteType) => {
    expect(after('do_create', { status: 201, data: { id: 'd1', partyId: 'p1', noteType } })).toEqual([]);
    const [look, bill] = after('do_create', { status: 201, data: { id: 'd1', partyId: 'p1', noteType: 'SALES' } });
    expect(look.untuk).toContain('openQty');
    expect(bill.untuk).toContain('atau sebagian');
  });

  it("nothing after a Customer's own goods, a refusal, an answer cut to text, or a tool without a chain", () => {
    expect(after('gr_create', { data: { id: 'd1', partyId: 'p1', isCustomerOwned: true } })).toEqual([]);
    expect(after('gr_create', { ok: false, data: { id: 'd1' } })).toEqual([]);
    expect(after('gr_create', { data: '{"id":"d1"' })).toEqual([]);
    expect(after('coa_create', { data: { id: 'd1' } })).toEqual([]);
    expect(after('constructor', { data: { id: 'd1' } })).toEqual([]);
  });

  const request = (r: Record<string, unknown>) => after('appr_request_get', { data: { id: 'r1', requestedBy: 'u1', documentType: 'ai_tool:gr_create', payload: { args: { partyId: 'p1' } }, ...r } });

  it.each(['Pending', 'Executing', 'NeedsCheck'])('a request on %s is looked up again', (status) => {
    expect(request({ status })).toMatchObject([{ tool: 'appr_request_get', args: { id: 'r1' } }]);
  });

  it('an approved one goes on from its document, or to the request it was passed on to', () => {
    expect(request({ status: 'Approved', documentId: 'd1' })).toMatchObject([{ tool: 'gr_get', args: { id: 'd1' } }, { tool: 'pi_create', args: { partyId: 'p1' } }]);
    expect(request({ status: 'Approved', documentType: 'ai_tool:do_create', payload: { result: { approvalId: 'r2' } } })).toMatchObject([{ tool: 'appr_request_get', args: { id: 'r2' } }]);
    // so_generate_do is not told the Customer, so the note is read for it first.
    const delivered = request({ status: 'Approved', documentType: 'ai_tool:so_generate_do', documentId: 'd1', payload: { args: { id: 'o1' } } });
    expect(delivered).toMatchObject([{ tool: 'do_get', args: { id: 'd1' } }, { tool: 'do_pending', args: {} }, { tool: 'si_create', args: {} }]);
    // The payload of a document request is what the caller sent, so a `result` in it means nothing.
    expect(request({ status: 'Approved', documentType: 'PurchaseInvoice', documentId: 'd1', payload: { partyId: 'p1', result: { approvalId: 'r2' } } })).toMatchObject([{ tool: 'pi_get' }, { tool: 'pay_record', args: { partyId: 'p1' } }]);
    expect(request({ status: 'Approved', documentType: 'SalesReturn', documentId: 'd1' })).toEqual([]);
    expect(request({ status: 'Approved' })).toEqual([]);
  });

  it('one sent back for revision is resubmitted, or called again when it cannot be', () => {
    for (const documentType of ['PurchaseInvoice', 'PurchaseReturn', 'ProductionRun']) expect(request({ status: 'NeedsRevision', documentType })).toMatchObject([{ tool: 'appr_resubmit', args: { id: 'r1' } }]);
    expect(request({ status: 'NeedsRevision' })).toMatchObject([{ tool: 'gr_create', args: {} }]);
    // Sent again since: the write tool is not named, only where to look.
    const decidedAt = '2609-03-04T17:00:00.000Z';
    const resent = (r: Resent) => suggestedSteps({ actor, tool: 'appr_request_get', args: {}, resent: r, answer: { ok: true, data: { id: 'r1', requestedBy: 'u1', documentType: 'ai_tool:gr_create', status: 'NeedsRevision', decidedAt } } });
    expect(resent({ requests: ['r2'], ran: false })).toMatchObject([{ tool: 'appr_request_get', args: { id: 'r2' } }]);
    expect(resent({ requests: ['r2', 'r3'], ran: false })).toMatchObject([{ tool: 'appr_requests_list', args: { mine: true, sejak: '2609-03-05' } }]);
    expect(resent({ requests: ['r2'], ran: true })).toMatchObject([{ tool: 'gr_list' }, { tool: 'appr_request_get' }]);
    expect(request({ status: 'NeedsRevision', documentType: 'SalesReturn' })).toEqual([]);
    expect(request({ status: 'Rejected' })).toEqual([]);
  });

  it('a list that was cut goes on after the last row shown', () => {
    const rows = Array.from({ length: 25 }, (_v, i) => ({ id: `r${i}` }));
    expect(after('appr_requests_list', { data: rows })).toEqual([]);
    expect(after('appr_requests_list', { data: rows, truncated: { shown: 25, total: 100 } }, { status: 'Approved' })).toMatchObject([{ tool: 'appr_requests_list', args: { status: 'Approved', page: 2, limit: 25 } }]);
  });
});

describe('nextStepsFor', () => {
  it('a failure to look up the rights leaves the answer without steps', async () => {
    expect(await nextStepsFor({ actor, tool: 'gr_create', args: {}, answer: { ok: true, data: { id: 'd1', partyId: 'p1' } } })).toEqual([]);
  });
});
