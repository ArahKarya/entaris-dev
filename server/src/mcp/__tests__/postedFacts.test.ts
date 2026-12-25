import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
  return { updateMany: vi.fn() };
});
vi.mock('../../lib/prisma', () => ({ prisma: { mcpCallLog: { updateMany: m.updateMany } } }));

import { listTools } from '../../ai/registry';
import { recordFacts } from '../callLog';
import { nothingPosted, postedFacts, POSTING_TOOLS, postingUnknown } from '../postedFacts';

const ID = '11111111-1111-4111-8111-111111111111';

describe('postedFacts', () => {
  it('reads id, number and value where each route puts them', () => {
    expect(postedFacts('pay_record', {}, 201, { id: ID, paymentNumber: 'PAY-1', amount: '1500.5' })).toEqual({ docId: ID, docNumber: 'PAY-1', amount: '1500.50' });
    expect(postedFacts('si_create', {}, 201, { id: ID, invoiceNumber: 'INV-1', grandTotal: 0.1 + 0.2 })).toEqual({ docId: ID, docNumber: 'INV-1', amount: '0.30' });
    expect(postedFacts('je_create', {}, 201, { id: ID, entryNumber: 'JV-1', items: [{ debit: '10.10', credit: 0 }, { debit: '0', credit: '30.30' }, { debit: 20.2 }] })).toMatchObject({ docNumber: 'JV-1', amount: '30.30' });
    expect(postedFacts('si_close_remainder', { id: 'inv' }, 201, { adjustment: { id: ID, adjustmentNumber: 'ARJ-1', amount: 7 }, invoice: { id: 'inv' } })).toEqual({ docId: ID, docNumber: 'ARJ-1', amount: '7.00' });
    expect(postedFacts('cdep_refund', { id: 'dep' }, 200, { offsetApplied: 5, cashRefunded: 6, refundPaymentId: null, refundPaymentNumber: null })).toEqual({ docId: 'dep', amount: '11.00' });
    expect(postedFacts('je_cancel', { id: ID }, 200, { message: 'Jurnal dibatalkan.' })).toEqual({ docId: ID });
    expect(postedFacts('quot_create', {}, 201, { id: ID, quotationNumber: 'Q-1', grandTotal: '9' })).toEqual({ docId: ID, docNumber: 'Q-1', amount: '9.00' });
  });

  it('an EAM bill tells what was billed, never the cost on the service log', () => {
    const log = { id: ID, biaya: '500000', purchaseInvoiceId: 'pi' };
    expect(postedFacts('eambill_pay', {}, 200, { data: { ...log, postedAmount: '5000000.00' } })).toEqual({ docId: ID, amount: '5000000.00' });
    expect(postedFacts('eambill_pay', {}, 200, { data: log })).toEqual({ docId: ID });
    expect(postedFacts('eambill_pay', {}, 200, { data: { id: ID, amount: '1', paidAmount: '750000' } })).toEqual({ docId: ID, amount: '750000.00' });
    expect(postedFacts('eambill_pay', {}, 200, { data: { id: ID, entryNumber: 'JV-1', items: [{ debit: '500000' }, { debit: 0 }] } })).toEqual({ docId: ID, docNumber: 'JV-1', amount: '500000.00' });
  });

  it('leaves out what is not there instead of guessing', () => {
    expect(postedFacts('pay_record', {}, 201, { id: ID, amount: 'dua juta' })).toEqual({ docId: ID });
    expect(postedFacts('je_create', {}, 201, { id: ID, items: [{ debit: 5 }, {}] })).toEqual({ docId: ID });
    expect(postedFacts('pay_record', {}, 201, { id: ID, amount: 1e30 })).toEqual({ docId: ID });
    expect(postedFacts('gr_create', {}, 201, { id: ID, sttNumber: 'STT-1' })).toEqual({ docId: ID, docNumber: 'STT-1' });
    for (const answer of [null, 'teks', [1], { items: 3 }]) expect(postedFacts('je_create', {}, 201, answer)).toEqual({});
  });

  it('a request for approval, a refusal and an answer that posted nothing are no posting', () => {
    expect(postedFacts('pi_create', {}, 202, { pendingApproval: true, request: { id: ID } })).toEqual({});
    expect(postedFacts('pay_record', {}, 400, { error: 'x' })).toEqual({});
    for (const [tool, answer] of [
      ['fa_depreciate_bulk', { dryRun: true, posted: 0, totalAmount: 900 }], ['fa_depreciate_bulk', { posted: 0, totalAmount: 0 }],
      ['rec_execute', { success: false, result: { id: ID, entryNumber: 'JV-1' } }], ['fa_create', { id: ID, acquisitionJournalEntry: null, acquisitionCost: 5 }],
      ['kas_draft_posting', { draftId: ID, postedCount: 0 }], ['ga_veh_add_service', { id: ID, journalEntry: null }],
      ['payreq_cancel', { id: ID, number: 'PR-1', totalAmount: '5', status: 'CANCELLED' }],
    ] as const) expect(nothingPosted(postedFacts(tool, {}, 200, answer)), tool).toBe(true);
    expect(nothingPosted(postedFacts('fa_depreciate_bulk', {}, 200, { posted: 2, totalAmount: 900 }))).toBe(false);
    expect(postedFacts('payreq_cancel', {}, 200, { id: ID, number: 'PR-1', totalAmount: '9', accrualVoided: '2000000.00' })).toEqual({ docId: ID, docNumber: 'PR-1', amount: '2000000.00' });
    // Recorded, but its answer is gone: unknown, not nothing.
    expect(postedFacts('payreq_cancel', { id: ID }, 200, null)).toEqual({ docId: ID });
  });

  it('arguments that decide are never guessed, and an unread answer is no posting for certain', () => {
    const asset = { id: ID, assetNumber: 'FA-1' };
    expect(postedFacts('fa_confirm_legacy', { id: ID, closedMonths: 'ARREARS' }, 200, asset)).toEqual({ docId: ID, docNumber: 'FA-1' });
    expect(nothingPosted(postedFacts('fa_confirm_legacy', { id: ID }, 200, asset))).toBe(true);
    expect(postedFacts('fa_confirm_legacy', null, 200, asset)).toEqual({ docId: ID, docNumber: 'FA-1' });
    // Without an answer the argument is the source (here the order), not what was made of it.
    expect(postedFacts('so_generate_do', { id: ID }, 200, null)).toEqual({});
    expect(postedFacts('fa_import', {}, 200, { created: [{ ...asset, journalEntryId: 'j' }] })).toEqual({ docId: ID, docNumber: 'FA-1' });
    expect([postingUnknown('payreq_cancel', {}), postingUnknown('fa_depreciate_bulk', {}), postingUnknown('pay_record', {}), postingUnknown('payreq_cancel', { docId: ID })]).toEqual([true, true, false, false]);
  });

  it('every posting tool is a write of the registry, and every critical cancel and journal tool is listed', () => {
    const writes = new Map(listTools().filter((t) => t.risk !== 'read').map((t) => [t.name, t]));
    expect(Object.keys(POSTING_TOOLS).filter((n) => !writes.has(n))).toEqual([]);
    // Reviewed: they write no journal, money document or stock of the books.
    const elsewhere = new Set(['payreq_approve', 'appr_approve', 'gmr_cancel', 'gmr_receive_item', 'gi_movement_create', 'gi_stock_set', 'gm_wo_add_parts', 'inv_item_delete', 'gm_wo_cancel']);
    const posts = [...writes.values()].filter((t) => t.risk === 'critical' && !elsewhere.has(t.name) && !/^Tidak ada|^Tidak membuat|^Menghapus/.test(t.postingEffect ?? ''));
    expect(posts.map((t) => t.name).filter((n) => !(n in POSTING_TOOLS))).toEqual([]);
  });

  it('a value that cannot be stored never fails the call', async () => {
    m.updateMany.mockRejectedValue(new Error('numeric field overflow'));
    await expect(recordFacts({ id: 'log' }, { docNumber: 'JV-1' })).resolves.toBeUndefined();
    expect(m.updateMany).toHaveBeenCalledTimes(1);
  });
});
