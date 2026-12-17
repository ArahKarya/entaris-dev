import { describe, it, expect, vi, beforeEach } from 'vitest';

const { submitRun, genNumber } = vi.hoisted(() => ({
  submitRun: vi.fn(),
  genNumber: vi.fn().mockResolvedValue('DPR-202610-0001'),
}));
vi.mock('../productionRunSubmit', () => ({ submitProductionRunInTx: (...a: any[]) => submitRun(...a) }));
vi.mock('../../utils/documentNumber', () => ({ generateDocumentNumber: (...a: any[]) => genNumber(...a) }));

import {
  summarizeDraftPayload, buildStockWarnings, createDraft, updateDraft, discardDraft,
  postDraftDirect, postDraftForApproval, markDraftPostedByApproval, returnDraftToEditable,
} from '../productionRunDraft';
import { BusinessError } from '../../utils/errors';
import { PRODUCTION_BASIS_NO_MASS } from '../production/productionCosting';

const BODY: any = {
  date: '2026-10-01',
  inputs: [{ itemId: 'gkp', quantity: 1000 }],
  outputs: [{ itemId: 'brs', quantity: 600 }, { itemId: 'sek', quantity: 200, unitPrice: 100, isByProduct: true }],
  costs: [], processIds: [], runMachines: [], downtimes: [], allowNegativeStock: false,
};
const NAMES = new Map([['gkp', 'GKP'], ['brs', 'Beras'], ['sek', 'Sekam']]);

/** Fake tx with an in-memory draft table honouring updateMany status guards. */
function makeTx(initial: Record<string, any> = {}) {
  const drafts = new Map<string, any>(Object.entries(initial));
  const matches = (d: any, where: any) => Object.entries(where).every(([k, v]) => d[k] === v);
  const tx: any = {
    drafts,
    inventoryItem: {
      findMany: vi.fn().mockResolvedValue([
        { id: 'gkp', name: 'GKP', unit: 'kg' },
        { id: 'brs', name: 'Beras', unit: 'kg' },
        { id: 'sek', name: 'Sekam', unit: 'kg' },
      ]),
    },
    // GKP: 400 kg at the default warehouse A, 5.000 kg at B (stock elsewhere does not count).
    warehouse: {
      findFirst: vi.fn().mockResolvedValue({ id: 'wh-a' }),
      findUnique: vi.fn(async ({ where }: any) => ({ name: where.id === 'wh-a' ? 'Gudang A' : 'Gudang B' })),
    },
    inventoryStock: {
      findMany: vi.fn(async ({ where }: any) => [
        { itemId: 'gkp', warehouseId: 'wh-a', currentStock: 400 },
        { itemId: 'gkp', warehouseId: 'wh-b', currentStock: 5000 },
      ].filter((r) => where.OR.some((p: any) => p.itemId === r.itemId && p.warehouseId === r.warehouseId))),
    },
    approvalRequest: { create: vi.fn().mockResolvedValue({ id: 'req-1' }) },
    // No active ProductionRun rule: queueApproval snapshots requiredRole null.
    approvalRule: { findFirst: vi.fn().mockResolvedValue(null) },
    productionRunDraft: {
      create: vi.fn(async ({ data }: any) => { const d = { id: 'd1', ...data }; drafts.set('d1', d); return d; }),
      findUnique: vi.fn(async ({ where }: any) => drafts.get(where.id) ?? null),
      count: vi.fn(async ({ where }: any) => [...drafts.values()].filter((d) => matches(d, where)).length),
      update: vi.fn(async ({ where, data }: any) => { Object.assign(drafts.get(where.id), data); return drafts.get(where.id); }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const d of drafts.values()) if (matches(d, where)) { Object.assign(d, data); count++; }
        return { count };
      }),
    },
  };
  return tx;
}
const draftRow = (over: any = {}) => ({ id: 'd1', draftNumber: 'DPR-202610-0001', status: 'Draft', createdById: 'u1', payload: BODY, ...over });

beforeEach(() => {
  submitRun.mockReset();
  submitRun.mockResolvedValue({ id: 'run-1', runNumber: 'PR-202610-0001' });
});

describe('pure helpers', () => {
  it('summarizes quantities and main output', () => {
    expect(summarizeDraftPayload(BODY, NAMES)).toMatchObject({ inputQty: 1000, outputQty: 800, mainOutput: 'Beras', inputNames: ['GKP'] });
  });
  it('warns when stock is short, aggregating per item', () => {
    const w = buildStockWarnings(
      [{ itemId: 'gkp', quantity: 300 }, { itemId: 'gkp', quantity: 300 }],
      new Map([['gkp', { name: 'GKP', unit: 'kg', currentStock: 400 }]]),
      'Gudang A',
    );
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("'GKP' di gudang Gudang A");
  });
  it('no warning when enough stock', () => {
    expect(buildStockWarnings([{ itemId: 'gkp', quantity: 10 }], new Map([['gkp', { name: 'GKP', unit: 'kg', currentStock: 400 }]]), 'Gudang A')).toEqual([]);
  });
});

describe('create / update / discard', () => {
  it('creates a draft with raw payload, summary and stock warning, no run submitted', async () => {
    const tx = makeTx();
    const r = await createDraft(tx, BODY, { raw: true }, 'u1');
    expect(r.draft.status).toBe('Draft');
    expect(r.draft.draftNumber).toBe('DPR-202610-0001');
    expect(r.draft.payload).toEqual({ raw: true });
    expect(r.warnings).toHaveLength(1);
    expect(submitRun).not.toHaveBeenCalled();
  });
  it('warns against the payload warehouse, not stock held elsewhere', async () => {
    const atB = await createDraft(makeTx(), { ...BODY, warehouseId: 'wh-b' }, BODY, 'u1');
    expect(atB.warnings).toEqual([]);
    const atA = await createDraft(makeTx(), { ...BODY, warehouseId: 'wh-a', inputs: [{ itemId: 'gkp', quantity: 300 }, { itemId: 'gkp', quantity: 300 }] }, BODY, 'u1');
    expect(atA.warnings).toEqual(["Stok 'GKP' di gudang Gudang A saat ini 400 kg, dibutuhkan 600 kg. Dicek ulang saat posting."]);
  });
  it('skips warnings when allowNegativeStock', async () => {
    const r = await createDraft(makeTx(), { ...BODY, allowNegativeStock: true }, BODY, 'u1');
    expect(r.warnings).toEqual([]);
  });
  it('updates only while Draft', async () => {
    await expect(updateDraft(makeTx({ d1: draftRow() }), 'd1', BODY, BODY, 'u1')).resolves.toBeTruthy();
    await expect(updateDraft(makeTx({ d1: draftRow({ status: 'Posted' }) }), 'd1', BODY, BODY, 'u1')).rejects.toBeInstanceOf(BusinessError);
  });
  it('discards only Draft', async () => {
    const tx = makeTx({ d1: draftRow() });
    await discardDraft(tx, 'd1', 'u1');
    expect(tx.drafts.get('d1').status).toBe('Discarded');
    await expect(discardDraft(tx, 'd1', 'u1')).rejects.toBeInstanceOf(BusinessError);
    await expect(discardDraft(makeTx({ d1: draftRow({ status: 'PendingApproval' }) }), 'd1', 'u1')).rejects.toBeInstanceOf(BusinessError);
  });
});

describe('posting', () => {
  it('bypass: claims, submits the run, records run id', async () => {
    const tx = makeTx({ d1: draftRow() });
    const run = await postDraftDirect(tx, 'd1', 'admin');
    expect(run.id).toBe('run-1');
    expect(submitRun).toHaveBeenCalledTimes(1);
    expect(tx.drafts.get('d1')).toMatchObject({ status: 'Posted', postedRunId: 'run-1', postedRunNumber: 'PR-202610-0001', postedById: 'admin' });
  });
  it('double post: second claim is refused and submits nothing', async () => {
    const tx = makeTx({ d1: draftRow() });
    await postDraftDirect(tx, 'd1', 'admin');
    await expect(postDraftDirect(tx, 'd1', 'admin')).rejects.toBeInstanceOf(BusinessError);
    expect(submitRun).toHaveBeenCalledTimes(1);
  });
  it('propagates submit BusinessError (route rolls the tx back)', async () => {
    submitRun.mockRejectedValue(new BusinessError('Stok tidak cukup'));
    await expect(postDraftDirect(makeTx({ d1: draftRow() }), 'd1', 'admin')).rejects.toThrow('Stok tidak cukup');
  });
  it('non-bypass: queues approval with draft payload and label, no run', async () => {
    const tx = makeTx({ d1: draftRow() });
    const { request, amount } = await postDraftForApproval(tx, 'd1', 'u1');
    expect(request.id).toBe('req-1');
    expect(amount).toBe(1000);
    expect(tx.approvalRequest.create.mock.calls[0][0].data).toMatchObject({
      documentType: 'ProductionRun', documentNumber: 'Data Produksi DPR-202610-0001', requestedBy: 'u1', requiredRole: null,
    });
    expect(tx.drafts.get('d1')).toMatchObject({ status: 'PendingApproval', approvalRequestId: 'req-1' });
    expect(submitRun).not.toHaveBeenCalled();
    await expect(postDraftForApproval(tx, 'd1', 'u1')).rejects.toBeInstanceOf(BusinessError);
  });
  it('non-bypass: the approval amount is the input in kg (2 Ton + 500 kg; karung left out)', async () => {
    const payload = { ...BODY, inputs: [{ itemId: 'gkp', quantity: 2 }, { itemId: 'gkg', quantity: 500 }, { itemId: 'krg', quantity: 40 }] };
    const tx = makeTx({ d1: draftRow({ payload }) });
    tx.inventoryItem.findMany.mockResolvedValue([
      { id: 'gkp', name: 'GKP', unit: 'Ton' },
      { id: 'gkg', name: 'GKG', unit: 'Kg' },
      { id: 'krg', name: 'Karung', unit: 'Pcs' },
      { id: 'brs', name: 'Beras', unit: 'kg' },
      { id: 'sek', name: 'Sekam', unit: 'kg' },
    ]);
    const { amount } = await postDraftForApproval(tx, 'd1', 'u1');
    expect(amount).toBe(2500);
    expect(tx.approvalRequest.create.mock.calls[0][0].data).toMatchObject({ amount: 2500 });
  });
  /** A karung-only draft citing standard 'Giling' (active, every warehouse) with `basis`, sent as `sentBasis`. */
  const sackDraftTx = (basis: string, sentBasis: string) => {
    const payload = {
      ...BODY,
      inputs: [{ itemId: 'krg', quantity: 400 }],
      costs: [{ standardId: '22222222-2222-4222-8222-222222222222', description: 'Giling', costSide: 'InputSide', basis: sentBasis, rate: 300 }],
    };
    const tx = makeTx({ d1: draftRow({ payload }) });
    tx.inventoryItem.findMany.mockResolvedValue([
      { id: 'krg', name: 'Karung', unit: 'Pcs' },
      { id: 'brs', name: 'Beras', unit: 'kg' },
      { id: 'sek', name: 'Sekam', unit: 'kg' },
    ]);
    tx.productionCostStandard = {
      findMany: vi.fn().mockResolvedValue([{
        id: '22222222-2222-4222-8222-222222222222', name: 'Giling', isActive: true, costSide: 'InputSide', basis, defaultRate: 300,
        itemId: null, warehouseId: null, item: null, warehouse: null,
      }]),
    };
    return tx;
  };
  it('non-bypass: a per-kg cost with no kg input is refused before it is queued, on the standard\'s basis (PRODUCTION_BASIS_NO_MASS)', async () => {
    // The standard is per kg of input; the Fixed basis the client sent is not the one the approval uses.
    const tx = sackDraftTx('InputQty', 'Fixed');
    await expect(postDraftForApproval(tx, 'd1', 'u1')).rejects.toMatchObject({ code: PRODUCTION_BASIS_NO_MASS });
    expect(tx.approvalRequest.create).not.toHaveBeenCalled();
  });
  it('non-bypass: a Fixed standard sent as per kg on a karung-only run is queued', async () => {
    const tx = sackDraftTx('Fixed', 'InputQty');
    await postDraftForApproval(tx, 'd1', 'u1');
    expect(tx.approvalRequest.create).toHaveBeenCalledTimes(1);
  });
  it('rejects an invalid stored payload', async () => {
    await expect(postDraftForApproval(makeTx({ d1: draftRow({ payload: {} }) }), 'd1', 'u1')).rejects.toBeInstanceOf(BusinessError);
  });
});

describe('approval outcome', () => {
  it('approve marks linked draft Posted; legacy request (no draft) is a no-op', async () => {
    const tx = makeTx({ d1: draftRow({ status: 'PendingApproval', approvalRequestId: 'req-1' }) });
    expect(await markDraftPostedByApproval(tx, 'req-1', { id: 'run-9', number: 'PR-9' }, 'admin')).toBe(1);
    expect(tx.drafts.get('d1')).toMatchObject({ status: 'Posted', postedRunId: 'run-9' });
    expect(await markDraftPostedByApproval(tx, 'legacy-req', { id: 'r', number: 'n' }, 'admin')).toBe(0);
  });
  it('a second approve of a draft-linked request throws NOT_POSTABLE instead of posting another run', async () => {
    const tx = makeTx({ d1: draftRow({ status: 'PendingApproval', approvalRequestId: 'req-1' }) });
    await markDraftPostedByApproval(tx, 'req-1', { id: 'run-9', number: 'PR-9' }, 'admin');
    const err = await markDraftPostedByApproval(tx, 'req-1', { id: 'run-10', number: 'PR-10' }, 'admin').catch((e) => e);
    expect(err).toBeInstanceOf(BusinessError);
    expect(err).toMatchObject({ code: 'NOT_POSTABLE', message: 'Draft sudah diproses atau tidak lagi berstatus Draft.' });
    expect(tx.drafts.get('d1')).toMatchObject({ status: 'Posted', postedRunId: 'run-9' });
  });
  it('reject returns draft to Draft with note and detaches the request', async () => {
    const tx = makeTx({ d1: draftRow({ status: 'PendingApproval', approvalRequestId: 'req-1' }) });
    expect(await returnDraftToEditable(tx, 'req-1', 'Data keliru')).toBe(true);
    expect(tx.drafts.get('d1')).toMatchObject({ status: 'Draft', approvalRequestId: null, lastError: 'Ditolak: Data keliru' });
    expect(await returnDraftToEditable(tx, 'req-1', 'x')).toBe(false);
  });
});
