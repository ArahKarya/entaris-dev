import { describe, it, expect, vi, beforeEach } from 'vitest';

const { notifyApprovers, notifyUsers, editRun, reviseInv, db } = vi.hoisted(() => ({
  notifyApprovers: vi.fn().mockResolvedValue(1),
  notifyUsers: vi.fn().mockResolvedValue(1),
  editRun: vi.fn(),
  reviseInv: vi.fn(),
  db: { approvalRequest: {}, productionRun: {}, purchaseInvoice: {}, purchaseLandedCostAllocation: {}, inventoryItem: {}, user: {}, warehouse: { findFirst: async () => null, findMany: async () => [] }, transactionAttachment: {}, fiscalYear: {}, $transaction: undefined, $queryRaw: undefined } as any,
}));
vi.mock('../notificationService', () => ({ notifyUsers: (...a: any[]) => notifyUsers(...a) }));
vi.mock('../approvalNotice', async (orig) => ({ ...(await orig<typeof import('../approvalNotice')>()), notifyApprovers: (...a: any[]) => notifyApprovers(...a) }));
vi.mock('../productionRunEdit', () => ({ editProductionRunInTx: (...a: any[]) => editRun(...a) }));
vi.mock('../purchaseInvoiceRevise', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../purchaseInvoiceRevise')>()),
  revisePurchaseInvoiceInTx: (...a: any[]) => reviseInv(...a),
}));
vi.mock('../purchaseInvoiceSubmit', () => ({ submitPurchaseInvoiceInTx: vi.fn() }));
vi.mock('../productionRunSubmit', () => ({ submitProductionRunInTx: vi.fn() }));
vi.mock('../salesReturnSubmit', () => ({ submitSalesReturnInTx: vi.fn() }));
vi.mock('../deliveryOrderSubmit', () => ({ submitDeliveryOrderInTx: vi.fn() }));
vi.mock('../purchaseOrderSubmit', () => ({ applyPurchaseOrderApprovalDecisionInTx: vi.fn() }));
vi.mock('../permissionService', () => ({ hasCap: vi.fn() }));

vi.mock('../../lib/prisma', () => ({ prisma: db }));
// Who may decide is approvalAuthority's own test (approvalAuthority.test.ts); here every actor may.
vi.mock('../approvalAuthority', async (orig) => ({
  ...(await orig<typeof import('../approvalAuthority')>()),
  assertCanDecide: async () => ({ selfDecisionReason: null }),
  snapshotRequiredRoleInTx: async () => null,
}));

import {
  buildProductionBefore, buildProductionEditComparison, buildInvoiceBefore, buildInvoiceReviseComparison,
  buildApprovalComparison, splitStoredPayload, queueEditApproval, PENDING_EXISTS_MESSAGE, BEFORE_KEY,
} from '../approvalEditRequests';
import { decideApproval } from '../approvalDecision';
import { GATED_DOCUMENT_TYPES, GATED_LABELS } from '../approvalGate';

const RUN = {
  runNumber: 'PR-0001', date: new Date('2026-10-01T00:00:00Z'), fiscalYearId: 'fy-2026', isCancelled: false, computedHpp: 8000,
  items: [
    { itemId: 'gkp', lineType: 'Input', quantity: 1000, item: { name: 'GKP' } },
    { itemId: 'brs', lineType: 'Output', quantity: 600, item: { name: 'Beras' } },
    { itemId: 'sek', lineType: 'ByProduct', quantity: 200, item: { name: 'Sekam' } },
  ],
};
const FY_2026 = { id: 'fy-2026', name: '2026', isClosed: false };
const RUN_BODY = {
  date: '2026-10-01', inputs: [{ itemId: 'gkp', quantity: 1100 }],
  outputs: [{ itemId: 'brs', quantity: 600 }, { itemId: 'sek', quantity: 200, isByProduct: true, unitPrice: 100 }],
};
const PI = {
  invoiceNumber: 'PI-1', status: 'Submitted', grandTotal: 1000000,
  items: [{ id: '11111111-1111-4111-8111-111111111111', itemName: 'GKP', quantity: 100, unit: 'kg', rate: 10000, isLandedCost: false }],
};
const PI_BODY = { lines: [{ itemId: '11111111-1111-4111-8111-111111111111', newRate: 10500 }], reason: 'Koreksi harga supplier' };
/** A preview line (RevisionSummaryLine) that adds PPN 11% at the same rate: only the terms show it. */
const PREVIEW_LINE = {
  itemId: '11111111-1111-4111-8111-111111111111', itemName: 'GKP', delta: '110000.00',
  old: { rate: '10000', discount: '0', taxPct: '0', pphPct: '0', potonganItem: '0', amount: '1000000.00' },
  new: { rate: '10000', discount: '0', taxPct: '11', pphPct: '0', potonganItem: '0', amount: '1110000.00' },
};

describe('comparison builders', () => {
  it('production: flags only changed rows and sums totals', () => {
    const cmp = buildProductionEditComparison(buildProductionBefore(RUN), RUN_BODY);
    const summary = cmp.sections[0].rows;
    expect(summary.find((r) => r.label === 'Total input')).toMatchObject({ before: 1000, after: 1100, changed: true });
    expect(summary.find((r) => r.label === 'Tanggal produksi')?.changed).toBe(false);
    expect(summary.find((r) => r.label === 'Yield produk utama')).toMatchObject({ before: 60, after: 54.55 });
    const out = cmp.sections[2].rows;
    expect(out.map((r) => r.changed)).toEqual([false, false]);
    expect(out[1].label).toContain('produk sampingan');
  });
  it('production: item removed/added shows 0 on the missing side', () => {
    const cmp = buildProductionEditComparison(buildProductionBefore(RUN, { x: 'Jagung' }), { ...RUN_BODY, inputs: [{ itemId: 'x', quantity: 5 }] });
    const rows = cmp.sections[1].rows;
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'GKP', before: 1000, after: 0, changed: true }),
      expect.objectContaining({ label: 'Jagung', before: 0, after: 5, changed: true }),
    ]));
  });
  it('invoice: computes delta and new total', () => {
    const cmp = buildInvoiceReviseComparison(buildInvoiceBefore(PI), PI_BODY);
    expect(cmp.sections[0].rows[0]).toMatchObject({ before: 1000000, after: 1050000, changed: true });
    expect(cmp.sections[0].rows[1].after).toBe(50000);
    expect(cmp.sections[1].rows[0]).toMatchObject({ before: 10000, after: 10500, changed: true });
  });
  it('invoice: rows from the stored preview show a PPN change at the same rate and the recomputed amount', () => {
    const body = { lines: [{ itemId: PREVIEW_LINE.itemId, newRate: 10000, taxPct: 11 }], reason: 'Koreksi PPN supplier', previewTotalDelta: 110000, previewLines: [PREVIEW_LINE] };
    const cmp = buildInvoiceReviseComparison(buildInvoiceBefore(PI), body);
    expect(cmp.sections[0].rows[0]).toMatchObject({ before: 1000000, after: 1110000, changed: true });
    expect(cmp.sections[1].rows).toEqual([
      expect.objectContaining({ label: 'GKP · harga per kg', before: 10000, after: 10000, changed: false }),
      expect.objectContaining({ label: 'GKP · PPN', kind: 'percent', before: 0, after: 11, changed: true }),
    ]);
    expect(cmp.sections[2].rows).toEqual([expect.objectContaining({ before: 1000000, after: 1110000, changed: true })]);
  });
  it('dispatcher returns null for creation types or missing snapshot, and uses request number', () => {
    expect(buildApprovalComparison({ documentType: 'ProductionRun', documentId: null, documentNumber: null, payload: {} })).toBeNull();
    expect(buildApprovalComparison({ documentType: 'ProductionRunEdit', documentId: 'r', documentNumber: 'PR-0001', payload: RUN_BODY })).toBeNull();
    const payload = { ...PI_BODY, [BEFORE_KEY]: buildInvoiceBefore(PI) };
    expect(buildApprovalComparison({ documentType: 'PurchaseInvoiceRevisePrice', documentId: 'i', documentNumber: 'PI-1', payload })).toMatchObject({ targetNumber: 'PI-1', targetId: 'i' });
  });
  it('registers new gated types with labels', () => {
    expect(GATED_DOCUMENT_TYPES).toContain('ProductionRunEdit');
    expect(GATED_LABELS.PurchaseInvoiceRevisePrice).toBe('Revisi Harga Invoice Pembelian');
    expect(GATED_LABELS.ProductionRunEdit).toBe('Ubah Data Produksi');
    expect(GATED_DOCUMENT_TYPES).toContain('SalesInvoiceCloseRemainder');
    expect(GATED_LABELS.SalesInvoiceCloseRemainder).toBe('Tutup Sisa Invoice Penjualan');
  });
  it('compares a queued remainder close: outstanding to 0 at the stored amount', () => {
    const payload = {
      amount: '6500.00', reason: 'selisih transfer',
      [BEFORE_KEY]: { kind: 'SalesInvoiceCloseRemainder', invoiceNumber: 'SI-1', customerName: 'CV A', grandTotal: 100000, outstanding: 6500 },
    };
    const cmp = buildApprovalComparison({ documentType: 'SalesInvoiceCloseRemainder', documentId: 'si', documentNumber: 'SI-1', payload });
    expect(cmp).toMatchObject({ targetType: 'SalesInvoice', targetId: 'si', targetNumber: 'SI-1' });
    expect(cmp!.sections[0].rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Sisa tagihan', before: 6500, after: 0, changed: true }),
      expect.objectContaining({ label: 'Jumlah penyesuaian', after: 6500 }),
    ]));
  });
});

describe('queueEditApproval', () => {
  let created: any;
  beforeEach(() => {
    vi.clearAllMocks();
    created = null;
    db.approvalRequest.findFirst = vi.fn().mockResolvedValue(null);
    db.approvalRequest.create = vi.fn(async ({ data }: any) => (created = { id: 'req1', ...data }));
    db.productionRun.findUnique = vi.fn().mockResolvedValue(RUN);
    db.purchaseInvoice.findUnique = vi.fn().mockResolvedValue(PI);
    db.purchaseLandedCostAllocation.findMany = vi.fn().mockResolvedValue([]);
    db.inventoryItem.findMany = vi.fn().mockResolvedValue([{ id: 'gkp', name: 'GKP', unit: 'Kg' }, { id: 'brs', name: 'Beras', unit: 'Kg' }]);
    db.user.findUnique = vi.fn().mockResolvedValue({ fullName: 'Staf' });
    db.$transaction = vi.fn(async (fn: any) => fn(db));
    db.fiscalYear.findUnique = vi.fn().mockResolvedValue(FY_2026);
    db.fiscalYear.findFirst = vi.fn().mockResolvedValue(FY_2026);
    db.$queryRaw = vi.fn(async (_sql: unknown, id: string) => (id === FY_2026.id ? [{ is_closed: FY_2026.isClosed }] : []));
  });

  it('queues a production edit with target number at request time, snapshot and notification', async () => {
    const r = await queueEditApproval(db, { documentType: 'ProductionRunEdit', targetId: 'run1', body: RUN_BODY, rawBody: RUN_BODY, userId: 'u1' });
    expect(r).toMatchObject({ ok: true, status: 202, body: { pendingApproval: true } });
    expect(created).toMatchObject({ documentType: 'ProductionRunEdit', documentId: 'run1', documentNumber: 'PR-0001', amount: 1100, requestedBy: 'u1', status: 'Pending' });
    expect(created.payload.date).toBe('2026-10-01');
    expect(created.payload[BEFORE_KEY].inputs[0].quantity).toBe(1000);
    expect(notifyApprovers).toHaveBeenCalledWith(r.ok && r.body.request, expect.objectContaining({ message: expect.stringContaining('PR-0001') }));
  });
  it('queues PI revise with the previewed new total as amount and stores previewTotalDelta and previewLines', async () => {
    // The preview is the real revision run in a transaction that rolls back (PPN included here).
    reviseInv.mockResolvedValue({
      id: 'inv1', invoiceNumber: 'PI-1', revision: { totalDelta: '55500.00', grandTotal: '1055500.00', lines: [PREVIEW_LINE] },
    });
    const r = await queueEditApproval(db, { documentType: 'PurchaseInvoiceRevisePrice', targetId: 'inv1', body: PI_BODY, rawBody: PI_BODY, userId: 'u2' });
    expect(r.ok).toBe(true);
    expect(created).toMatchObject({ documentNumber: 'PI-1', amount: 1055500 });
    expect(created.payload.previewTotalDelta).toBe(55500);
    expect(created.payload.previewLines).toEqual([PREVIEW_LINE]);
    expect(reviseInv.mock.calls[0][1]).toEqual({ invoiceId: 'inv1', lines: PI_BODY.lines, reason: PI_BODY.reason });
    expect(reviseInv.mock.calls[0][2]).toBe('u2');
    const cmp = buildInvoiceReviseComparison(buildInvoiceBefore(PI), created.payload);
    expect(cmp.sections[0].rows[1].after).toBe(55500);
  });
  it('stores the Supplier credit part of the preview, names it in the summary and shows it to the approver (PR-8.P9)', async () => {
    reviseInv.mockResolvedValue({
      id: 'inv1', invoiceNumber: 'PI-1', revision: { totalDelta: '-300000.00', toCredit: '100000.00', grandTotal: '700000.00', lines: [PREVIEW_LINE] },
    });
    const r = await queueEditApproval(db, { documentType: 'PurchaseInvoiceRevisePrice', targetId: 'inv1', body: PI_BODY, rawBody: { ...PI_BODY, previewToCredit: 0 }, userId: 'u2' });
    expect(r.ok).toBe(true);
    // The stored preview wins over what the client sent.
    expect(created.payload).toMatchObject({ previewTotalDelta: -300000, previewToCredit: 100000 });
    expect(notifyApprovers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: expect.stringMatching(/menjadi kredit Supplier Rp 100\.000/) }));
    const cmp = buildInvoiceReviseComparison(buildInvoiceBefore(PI), created.payload);
    expect(cmp.sections[0].rows).toContainEqual(expect.objectContaining({ label: 'Menjadi kredit Supplier', before: 0, after: 100000, changed: true }));
  });
  it('does not queue a revision the preview refuses', async () => {
    const { BusinessError } = await import('../../utils/errors');
    reviseInv.mockRejectedValue(new BusinessError('Invoice memiliki Retur Pembelian aktif.', 'PI_HAS_ACTIVE_RETURNS'));
    const r = await queueEditApproval(db, { documentType: 'PurchaseInvoiceRevisePrice', targetId: 'inv1', body: PI_BODY, rawBody: PI_BODY, userId: 'u2' });
    expect(r).toMatchObject({ ok: false, status: 400, code: 'PI_HAS_ACTIVE_RETURNS' });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
  it.each([
    ['cancelled run', () => (db.productionRun.findUnique = vi.fn().mockResolvedValue({ ...RUN, isCancelled: true })), 'ProductionRunEdit', 400],
    ['missing run', () => (db.productionRun.findUnique = vi.fn().mockResolvedValue(null)), 'ProductionRunEdit', 404],
    ['cancelled invoice', () => (db.purchaseInvoice.findUnique = vi.fn().mockResolvedValue({ ...PI, status: 'Cancelled' })), 'PurchaseInvoiceRevisePrice', 400],
    ['draft invoice', () => (db.purchaseInvoice.findUnique = vi.fn().mockResolvedValue({ ...PI, status: 'Draft' })), 'PurchaseInvoiceRevisePrice', 400],
  ] as const)('rejects invalid target (%s) without queueing', async (_n, arrange, type, status) => {
    arrange();
    const r = await queueEditApproval(db, { documentType: type, targetId: 't', body: type === 'ProductionRunEdit' ? RUN_BODY : PI_BODY, rawBody: {}, userId: 'u' });
    expect(r).toMatchObject({ ok: false, status });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
  const landedLine = { ...PI.items[0], itemName: 'Angkut', isLandedCost: true, inventoryItemId: null, goodsReceiptItemId: null };
  const sttLine = { id: '33333333-3333-4333-8333-333333333333', itemName: 'GKP', quantity: 100, unit: 'kg', rate: 10000, isLandedCost: false, inventoryItemId: 'gkp', goodsReceiptItemId: 'gri1' };
  it('queues a revision of a landed-cost line on an invoice whose goods come from STT lines (E5-R14)', async () => {
    db.purchaseInvoice.findUnique = vi.fn().mockResolvedValue({ ...PI, items: [sttLine, landedLine] });
    // Queueing runs the revision preview (decision #14), so the landed line reaches it instead of a refusal.
    reviseInv.mockResolvedValue({
      id: 'inv1', invoiceNumber: 'PI-1', revision: { totalDelta: '50000.00', grandTotal: '1050000.00', lines: [PREVIEW_LINE] },
    });
    const r = await queueEditApproval(db, { documentType: 'PurchaseInvoiceRevisePrice', targetId: 'inv1', body: PI_BODY, rawBody: PI_BODY, userId: 'u2' });
    expect(r.ok).toBe(true);
    expect(reviseInv).toHaveBeenCalledTimes(1);
    expect(created).toMatchObject({ documentType: 'PurchaseInvoiceRevisePrice', documentId: 'inv1', amount: 1050000 });
    expect(created.payload.previewTotalDelta).toBe(50000);
  });
  it('refuses a landed-cost line of an invoice without STT lines before queueing it (PI_REVISE_LANDED_NO_RECEIPT)', async () => {
    db.purchaseInvoice.findUnique = vi.fn().mockResolvedValue({ ...PI, items: [landedLine] });
    const r = await queueEditApproval(db, { documentType: 'PurchaseInvoiceRevisePrice', targetId: 'inv1', body: PI_BODY, rawBody: PI_BODY, userId: 'u2' });
    expect(r).toMatchObject({ ok: false, status: 400, code: 'PI_REVISE_LANDED_NO_RECEIPT' });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
  it('refuses an invoice with landed cost on another Supplier\'s STT before queueing it (PI_REVISE_LANDED_EXTERNAL)', async () => {
    db.purchaseLandedCostAllocation.findMany = vi.fn().mockResolvedValue([
      { goodsReceiptItem: { goodsReceiptId: 'gr1', goodsReceipt: { sttNumber: 'STT-1' } } },
    ]);
    const r = await queueEditApproval(db, { documentType: 'PurchaseInvoiceRevisePrice', targetId: 'inv1', body: PI_BODY, rawBody: PI_BODY, userId: 'u2' });
    expect(r).toMatchObject({ ok: false, status: 400, code: 'PI_REVISE_LANDED_EXTERNAL' });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
  /** A karung-only edit citing standard 'Giling' (active, every warehouse) with `basis`, sent as `sentBasis`. */
  const sackEdit = (basis: string, sentBasis: string) => {
    db.inventoryItem.findMany = vi.fn().mockResolvedValue([{ id: 'krg', name: 'Karung', unit: 'Pcs' }, { id: 'brs', name: 'Beras', unit: 'Kg' }]);
    db.warehouse = { findFirst: vi.fn().mockResolvedValue({ id: 'wh-1' }), findMany: vi.fn().mockResolvedValue([{ id: 'wh-1', name: 'Utama' }]) };
    db.productionCostStandard = {
      findMany: vi.fn().mockResolvedValue([{
        id: '22222222-2222-4222-8222-222222222222', name: 'Giling', isActive: true, costSide: 'InputSide', basis, defaultRate: 300,
        itemId: null, warehouseId: null, item: null, warehouse: null,
      }]),
    };
    const body = {
      ...RUN_BODY,
      inputs: [{ itemId: 'krg', quantity: 400 }],
      costs: [{ standardId: '22222222-2222-4222-8222-222222222222', description: 'Giling', costSide: 'InputSide', basis: sentBasis, rate: 300 }],
    };
    return queueEditApproval(db, { documentType: 'ProductionRunEdit', targetId: 'run1', body, rawBody: body, userId: 'u1' });
  };
  it('rejects a production edit whose per-kg cost has no kg input with PRODUCTION_BASIS_NO_MASS, on the standard\'s basis, without queueing', async () => {
    // The standard is per kg of input; the Fixed basis the client sent is not the one the approval uses.
    const r = await sackEdit('InputQty', 'Fixed');
    expect(r).toMatchObject({ ok: false, status: 400, code: 'PRODUCTION_BASIS_NO_MASS' });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
  it('queues a production edit citing a Fixed standard sent as per kg on a karung-only run', async () => {
    const r = await sackEdit('Fixed', 'InputQty');
    expect(r.ok).toBe(true);
  });
  it('rejects a production edit in a closed year with PERIOD_CLOSED, without queueing', async () => {
    db.fiscalYear.findUnique = vi.fn().mockResolvedValue({ ...FY_2026, isClosed: true });
    db.$queryRaw = vi.fn(async () => [{ is_closed: true }]);
    const r = await queueEditApproval(db, { documentType: 'ProductionRunEdit', targetId: 'run1', body: RUN_BODY, rawBody: RUN_BODY, userId: 'u1' });
    expect(r).toMatchObject({ ok: false, status: 400, code: 'PERIOD_CLOSED', error: expect.stringContaining('sudah ditutup') });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
  it('checks the new date too and reports a missing fiscal year as 400, not 404', async () => {
    db.fiscalYear.findFirst = vi.fn(async ({ where }: any) => (where.endDate.gte < new Date('2027-01-01T00:00:00Z') ? FY_2026 : null));
    const r = await queueEditApproval(db, { documentType: 'ProductionRunEdit', targetId: 'run1', body: { ...RUN_BODY, date: '2027-01-05' }, rawBody: {}, userId: 'u1' });
    expect(r).toMatchObject({ ok: false, status: 400, code: 'FISCAL_YEAR_MISSING' });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
  describe('a run with a stored manual HPP (E6-R7)', () => {
    const WH = '33333333-3333-4333-8333-333333333333';
    const REASON = 'Harga pasar beras turun bulan ini';
    const line = { unitPrice: null, isByProduct: false, priceIsManual: false, sourceMovementId: null, warehouseId: WH };
    const MANUAL_RUN = {
      ...RUN, computedHpp: 7000, hppManualOverride: true, hppOverridden: true, hppOverrideReason: REASON, runCosts: [],
      items: [
        { ...line, itemId: 'gkp', lineType: 'Input', quantity: 1000, item: { name: 'GKP' } },
        { ...line, itemId: 'brs', lineType: 'Output', quantity: 600, unitPrice: 7000, item: { name: 'Beras' } },
      ],
    };
    const kept = { date: '2026-10-01', warehouseId: WH, inputs: [{ itemId: 'gkp', quantity: 1000 }], outputs: [{ itemId: 'brs', quantity: 600, unitPrice: 7000 }], hppOverride: 7000 };
    const queue = (body: Record<string, unknown>) =>
      queueEditApproval(db, { documentType: 'ProductionRunEdit', targetId: 'run1', body: body as never, rawBody: body, userId: 'u1' });
    beforeEach(() => {
      db.productionRun.findUnique = vi.fn().mockResolvedValue(MANUAL_RUN);
    });

    it('queues an edit that keeps the value and the reason without the sender holding production.hpp_override', async () => {
      expect((await queue({ ...kept, hppOverrideReason: REASON })).ok).toBe(true);
    });
    it('refuses a re-costed edit keeping the override from a sender without the right', async () => {
      const r = await queue({ ...kept, hppOverrideReason: REASON, inputs: [{ itemId: 'gkp', quantity: 1100 }] });
      expect(r).toMatchObject({ ok: false, status: 403, code: 'PRODUCTION_HPP_OVERRIDE_FORBIDDEN' });
      expect(db.approvalRequest.create).not.toHaveBeenCalled();
    });
    it('refuses a new reason on an otherwise kept valuation from a sender without the right', async () => {
      const r = await queue({ ...kept, hppOverrideReason: 'koreksi salah input' });
      expect(r).toMatchObject({ ok: false, status: 403, code: 'PRODUCTION_HPP_OVERRIDE_FORBIDDEN' });
    });
  });
  it('rejects unknown invoice line', async () => {
    const r = await queueEditApproval(db, { documentType: 'PurchaseInvoiceRevisePrice', targetId: 'i', body: { ...PI_BODY, lines: [{ itemId: 'zzz', newRate: 1 }] }, rawBody: {}, userId: 'u' });
    expect(r).toMatchObject({ ok: false, status: 400 });
  });
  it('refuses a second pending request (409) and does not notify', async () => {
    db.approvalRequest.findFirst = vi.fn().mockResolvedValue({ id: 'old' });
    const r = await queueEditApproval(db, { documentType: 'ProductionRunEdit', targetId: 'run1', body: RUN_BODY, rawBody: RUN_BODY, userId: 'u1' });
    expect(r).toEqual({ ok: false, status: 409, error: PENDING_EXISTS_MESSAGE });
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
    expect(notifyApprovers).not.toHaveBeenCalled();
  });
});

describe('decideApproval for edit types', () => {
  let stored: any;
  // The decision's transaction: claim + edit + document id; `rolledBack` = it threw.
  let tx: any;
  let rolledBack: boolean;
  beforeEach(() => {
    vi.clearAllMocks();
    rolledBack = false;
    tx = { approvalRequest: { updateMany: vi.fn().mockResolvedValue({ count: 1 }), update: vi.fn().mockResolvedValue({}) } };
    db.approvalRequest.update = vi.fn().mockResolvedValue({});
    db.$transaction = vi.fn(async (fn: any) => {
      try { return await fn(tx); } catch (e) { rolledBack = true; throw e; }
    });
    db.transactionAttachment.updateMany = vi.fn();
  });
  /** Nothing committed: the claim rolled back with the failed edit, no write outside the tx. */
  const expectStillPending = () => {
    expect(rolledBack).toBe(true);
    expect(tx.approvalRequest.update).not.toHaveBeenCalled();
    expect(db.approvalRequest.update).not.toHaveBeenCalled();
  };
  const req = (documentType: string, payload: any, documentId: string | null = 'tid') => ({
    id: 'r1', documentType, documentId, documentNumber: 'N-1', payload, status: 'Pending', requestedBy: 'requester',
  });

  it('production edit: strips snapshot, validates, runs edit with requester as actor, keeps same number', async () => {
    stored = req('ProductionRunEdit', { ...RUN_BODY, [BEFORE_KEY]: buildProductionBefore(RUN) });
    db.approvalRequest.findUnique = vi.fn().mockResolvedValue(stored);
    editRun.mockResolvedValue({ id: 'tid', runNumber: 'PR-0001' });
    const r = await decideApproval({ requestId: 'r1', action: 'approve', actorUserId: 'admin' });
    expect(r).toMatchObject({ ok: true, status: 'Approved', docNumber: 'PR-0001' });
    const [, id, body, actor] = editRun.mock.calls[0];
    expect(id).toBe('tid'); expect(actor).toBe('requester');
    expect(body.inputs[0].quantity).toBe(1100);
    expect(body[BEFORE_KEY]).toBeUndefined();
    expect(tx.approvalRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'r1', status: 'Pending' }), data: expect.objectContaining({ status: 'Approved', approvedBy: 'admin' }),
    }));
    expect(tx.approvalRequest.update).toHaveBeenCalledWith({ where: { id: 'r1' }, data: { documentId: 'tid', documentNumber: 'PR-0001' } });
    expect(rolledBack).toBe(false);
  });
  it('PI revise: runs revise with stored lines/reason and the previewed total', async () => {
    db.approvalRequest.findUnique = vi.fn().mockResolvedValue(req('PurchaseInvoiceRevisePrice', { ...PI_BODY, previewTotalDelta: 50000, [BEFORE_KEY]: buildInvoiceBefore(PI) }, 'inv1'));
    reviseInv.mockResolvedValue({ id: 'inv1', invoiceNumber: 'PI-1' });
    const r = await decideApproval({ requestId: 'r1', action: 'approve', actorUserId: 'admin' });
    expect(r.ok).toBe(true);
    // Queued before PR-8.P9 (no previewToCredit): its preview could not make a credit, so 0 is expected.
    expect(reviseInv.mock.calls[0][1]).toEqual({ invoiceId: 'inv1', lines: PI_BODY.lines, reason: PI_BODY.reason, expectedTotalDelta: 50000, expectedToCredit: 0, expectedToInputVat: null });
    expect(reviseInv.mock.calls[0][2]).toBe('requester');
  });
  it('PI revise: passes the stored Supplier credit part of the preview as the expected credit (PR-8.P9)', async () => {
    db.approvalRequest.findUnique = vi.fn().mockResolvedValue(req('PurchaseInvoiceRevisePrice', { ...PI_BODY, previewTotalDelta: -300000, previewToCredit: 100000, [BEFORE_KEY]: buildInvoiceBefore(PI) }, 'inv1'));
    reviseInv.mockResolvedValue({ id: 'inv1', invoiceNumber: 'PI-1' });
    const r = await decideApproval({ requestId: 'r1', action: 'approve', actorUserId: 'admin' });
    expect(r.ok).toBe(true);
    expect(reviseInv.mock.calls[0][1]).toMatchObject({ expectedTotalDelta: -300000, expectedToCredit: 100000 });
  });
  it('PI revise queued without a preview: REVISION_PREVIEW_MISSING, nothing runs, the request stays Pending', async () => {
    db.approvalRequest.findUnique = vi.fn().mockResolvedValue(req('PurchaseInvoiceRevisePrice', { ...PI_BODY, [BEFORE_KEY]: buildInvoiceBefore(PI) }, 'inv1'));
    const r = await decideApproval({ requestId: 'r1', action: 'approve', actorUserId: 'admin' });
    expect(r).toMatchObject({ ok: false, code: 'REVISION_PREVIEW_MISSING' });
    expect(reviseInv).not.toHaveBeenCalled();
    expectStillPending();
  });
  it('state changed since request: error surfaces and request stays Pending', async () => {
    db.approvalRequest.findUnique = vi.fn().mockResolvedValue(req('ProductionRunEdit', RUN_BODY));
    const { BusinessError } = await import('../../utils/errors');
    editRun.mockRejectedValue(new BusinessError('Proses produksi yang sudah dibatalkan tidak bisa diubah.'));
    const r = await decideApproval({ requestId: 'r1', action: 'approve', actorUserId: 'admin' });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('dibatalkan') });
    expectStillPending();
  });
  it('production edit in a closed year: PERIOD_CLOSED reaches the caller and the request stays Pending', async () => {
    db.approvalRequest.findUnique = vi.fn().mockResolvedValue(req('ProductionRunEdit', RUN_BODY));
    const { BusinessError } = await import('../../utils/errors');
    editRun.mockRejectedValue(new BusinessError('Tahun buku 2025 sudah ditutup; produksi di periode ini tidak bisa diposting, diubah, atau dibatalkan. Buat koreksi di periode berjalan.', 'PERIOD_CLOSED'));
    const r = await decideApproval({ requestId: 'r1', action: 'approve', actorUserId: 'admin' });
    expect(r).toMatchObject({ ok: false, code: 'PERIOD_CLOSED' });
    expectStillPending();
  });
  it('invalid stored payload fails with clear error', async () => {
    db.approvalRequest.findUnique = vi.fn().mockResolvedValue(req('PurchaseInvoiceRevisePrice', { lines: [], reason: 'x' }));
    const r = await decideApproval({ requestId: 'r1', action: 'approve', actorUserId: 'admin' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Payload revisi harga tidak valid');
    expect(reviseInv).not.toHaveBeenCalled();
    expectStillPending();
  });
  it('splitStoredPayload tolerates garbage', () => {
    expect(splitStoredPayload(null)).toEqual({ body: {}, before: null });
  });
});
