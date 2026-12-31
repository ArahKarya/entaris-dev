import { describe, expect, it, vi } from 'vitest';
import { collectPayloadAccountIds, collectPayloadItemIds, collectPayloadStandardIds, loadApprovalLookups } from '../approvalContextLookups';

function makeDb() {
  return {
    party: { findUnique: vi.fn(async () => ({ id: 'p-250', name: 'Supplier ke-250' })) },
    inventoryItem: {
      findMany: vi.fn(async () => [
        { id: 'i-1', name: 'Gabah Kering Panen', unit: 'kg' },
        { id: 'i-2', name: 'Beras Premium', unit: 'karung' },
      ]),
    },
    productionCostStandard: {
      findMany: vi.fn(async () => [
        { id: 's-1', name: 'Listrik', costSide: 'InputSide', basis: 'InputQty', defaultRate: '300.0000', isActive: true },
      ]),
    },
    account: {
      findMany: vi.fn(async () => [
        { id: 'a-1', accountNumber: '6.1.4', name: 'Beban Pemeliharaan Mesin' },
        { id: 'a-2', accountNumber: '6.9', name: 'Beban Lain-lain' },
      ]),
    },
  };
}
const asDb = (db: ReturnType<typeof makeDb>) => db as unknown as Parameters<typeof loadApprovalLookups>[0];

describe('collectPayloadItemIds', () => {
  it('collects distinct item ids from production inputs and outputs', () => {
    const payload = { inputs: [{ itemId: 'i-1' }, { itemId: 'i-1' }, { itemId: '' }], outputs: [{ itemId: 'i-2' }, null] };
    expect(collectPayloadItemIds(payload)).toEqual(['i-1', 'i-2']);
  });

  it('returns nothing for payloads without production lines', () => {
    expect(collectPayloadItemIds(null)).toEqual([]);
    expect(collectPayloadItemIds({ items: [{ inventoryItemId: 'x' }] })).toEqual([]);
    expect(collectPayloadItemIds({ inputs: 'nope' })).toEqual([]);
  });
});

describe('loadApprovalLookups', () => {
  it('resolves the payload party and item names/units by id (no list cap involved)', async () => {
    const db = makeDb();
    const out = await loadApprovalLookups(asDb(db), { partyId: 'p-250', inputs: [{ itemId: 'i-1' }], outputs: [{ itemId: 'i-2' }] });
    expect(out.party).toEqual({ id: 'p-250', name: 'Supplier ke-250' });
    expect(out.items).toEqual({ 'i-1': { name: 'Gabah Kering Panen', unit: 'kg' }, 'i-2': { name: 'Beras Premium', unit: 'karung' } });
    expect(db.party.findUnique).toHaveBeenCalledWith({ where: { id: 'p-250' }, select: { id: true, name: true } });
    expect(db.inventoryItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['i-1', 'i-2'] } } }),
    );
  });

  it('resolves the Customer a production run is for', async () => {
    const db = makeDb();
    await loadApprovalLookups(asDb(db), { consignmentOwnerId: 'cust-x', inputs: [] });
    expect(db.party.findUnique).toHaveBeenCalledWith({ where: { id: 'cust-x' }, select: { id: true, name: true } });
  });

  it('skips queries when the payload has no party or items', async () => {
    const db = makeDb();
    const out = await loadApprovalLookups(asDb(db), { notes: 'x' });
    expect(out).toEqual({ party: null, items: {}, costStandards: {}, accounts: {} });
    expect(db.party.findUnique).not.toHaveBeenCalled();
    expect(db.account.findMany).not.toHaveBeenCalled();
    expect(db.inventoryItem.findMany).not.toHaveBeenCalled();
    expect(db.productionCostStandard.findMany).not.toHaveBeenCalled();
  });

  it('returns a null party when the id no longer exists', async () => {
    const db = makeDb();
    db.party.findUnique.mockResolvedValueOnce(null as never);
    expect((await loadApprovalLookups(asDb(db), { partyId: 'gone' })).party).toBeNull();
  });

  it('resolves the cited cost standards with their current rate, side and basis (E6-R6)', async () => {
    const db = makeDb();
    const out = await loadApprovalLookups(asDb(db), { costs: [{ standardId: 's-1', rate: 500 }, { standardId: 's-1' }, { description: 'Sewa' }] });
    expect(out.costStandards).toEqual({ 's-1': { name: 'Listrik', costSide: 'InputSide', basis: 'InputQty', defaultRate: 300, isActive: true } });
    expect(db.productionCostStandard.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['s-1'] } } }));
  });
});

describe('collectPayloadStandardIds', () => {
  it('collects distinct standard ids of the cost lines, skipping ad-hoc lines', () => {
    expect(collectPayloadStandardIds({ costs: [{ standardId: 'a' }, { standardId: 'a' }, { standardId: null }, null, {}] })).toEqual(['a']);
    expect(collectPayloadStandardIds({ costs: 'nope' })).toEqual([]);
    expect(collectPayloadStandardIds(null)).toEqual([]);
  });
});

describe('purchase invoice line accounts (E5-R10)', () => {
  it('collects distinct line accounts and the biayaLain account, skipping lines without one', () => {
    const payload = { items: [{ accountId: 'a-1' }, { accountId: 'a-1' }, { accountId: null }, null, {}], biayaLainAccountId: 'a-2' };
    expect(collectPayloadAccountIds(payload)).toEqual(['a-1', 'a-2']);
    expect(collectPayloadAccountIds({ items: 'nope', biayaLainAccountId: '' })).toEqual([]);
    expect(collectPayloadAccountIds(null)).toEqual([]);
  });

  it('resolves account number and name for the approval dialog', async () => {
    const db = makeDb();
    const out = await loadApprovalLookups(asDb(db), { items: [{ accountId: 'a-1' }], biayaLainAccountId: 'a-2' });
    expect(out.accounts).toEqual({
      'a-1': { accountNumber: '6.1.4', name: 'Beban Pemeliharaan Mesin' },
      'a-2': { accountNumber: '6.9', name: 'Beban Lain-lain' },
    });
    expect(db.account.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['a-1', 'a-2'] } } }));
  });
});
