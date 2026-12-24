/** Which document takes over the files of an approved AIRA request (mcp/requestDocument.ts). */
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789'; });
vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import { documentOfCall } from '../requestDocument';

const made = { id: 'baru', number: 'N-1' };

describe('documentOfCall', () => {
  it.each([
    ['pay_record', 'payment'], ['je_create', 'journal'], ['pi_create', 'purchase_invoice'], ['pret_create', 'purchase_return'], ['po_create', 'purchase_order'],
    ['si_create', 'sales_invoice'], ['sret_create', 'sales_return'], ['so_create', 'sales_order'], ['do_create', 'delivery_order'], ['gr_create', 'goods_receipt'],
    ['quot_create', 'quotation'], ['proforma_create', 'proforma_invoice'], ['stf_create', 'stock_transfer'], ['opn_create', 'stock_opname'], ['fa_create', 'fixed_asset'],
    ['do_from_invoice', 'delivery_order'], ['so_generate_do', 'delivery_order'], ['prod_draft_post', 'production_run'],
  ])('%s: the new document (%s)', (tool, type) => {
    expect(documentOfCall(tool, { id: 'lama', invoiceId: 'lama' }, made)).toEqual({ type, id: 'baru' });
    expect(documentOfCall(tool, {}, null)).toBeNull();
  });

  it.each([
    ['pay_cancel', 'payment'], ['pi_cancel', 'purchase_invoice'], ['si_cancel', 'sales_invoice'], ['do_cancel', 'delivery_order'], ['gr_cancel', 'goods_receipt'],
    ['po_close', 'purchase_order'], ['so_cancel', 'sales_order'], ['fa_dispose', 'fixed_asset'], ['prod_run_update', 'production_run'], ['si_close_remainder', 'sales_invoice'],
  ])('%s: the document it changes (%s), whatever the route answers', (tool, type) => {
    expect(documentOfCall(tool, { id: 'lama' }, made)).toEqual({ type, id: 'lama' });
    expect(documentOfCall(tool, { id: 'lama' }, null)).toEqual({ type, id: 'lama' });
  });

  it('a payment request: the journal of the payment, or the Payment that owns it', () => {
    const paid = (columns: object) => documentOfCall('payreq_pay', { id: 'pr' }, { id: 'pr', number: 'PR-1', status: 'PAID', ...columns });
    expect(paid({ journalEntryId: 'jv', paymentId: null })).toEqual({ type: 'journal', id: 'jv' });
    expect(paid({ journalEntryId: null, paymentId: 'pay' })).toEqual({ type: 'payment', id: 'pay' });
    expect(paid({ journalEntryId: null, paymentId: null })).toBeNull();
  });

  it('a cash book draft: its journal when there is one', () => {
    const posted = (...ids: string[]) => ({ journals: ids.map((journalEntryId) => ({ journalEntryId })) });
    expect(documentOfCall('kas_draft_posting', { id: 'd' }, posted('j1'))).toEqual({ type: 'journal', id: 'j1' });
    expect(documentOfCall('kas_draft_posting', { id: 'd' }, posted('j1', 'j2'))).toBeNull();
  });

  it('a 202: the request for the document', () => {
    expect(documentOfCall('do_create', {}, { pendingApproval: true, request: { id: 'permintaan' } })).toEqual({ type: 'approval_request', id: 'permintaan' });
  });

  it('nothing for master data, bulk calls and unknown tools', () => {
    for (const tool of ['party_create', 'fa_depreciate_bulk', 'fa_import', 'prod_draft_create', 'appr_approve', 'cdep_apply', 'constructor', 'tidak_ada']) {
      expect(documentOfCall(tool, { id: 'x' }, tool === 'prod_draft_create' ? { draft: { id: 'x' } } : made), tool).toBeNull();
    }
  });
});
