import { describe, it, expect, vi, type Mock } from 'vitest';

const models = vi.hoisted(() => ({} as Record<string, { findUnique: Mock }>));
vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({}, { get: (_t, key: string) => (models[key] ??= { findUnique: vi.fn() }) }),
}));
vi.mock('../../lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import {
  matchSnapshotTarget,
  captureBeforeSnapshot,
  SnapshotEntry,
  DEFAULT_SNAPSHOT_REGISTRY,
} from '../auditSnapshot';
import { REDACTED } from '../../utils/redact';

const ID = '3f2b8c1e-1234-4abc-9def-0123456789ab';

describe('matchSnapshotTarget (default registry)', () => {
  it('matches Tagihan EAM pay/cancel by kind and ignores unknown kinds', () => {
    expect(matchSnapshotTarget('POST', `/api/payment-requests/eam/VEHICLE_TAX/${ID}/pay`)?.entry.prefix).toBe('payment-requests/eam/VEHICLE_TAX');
    expect(matchSnapshotTarget('POST', `/api/payment-requests/eam/MATERIAL_REQUEST/${ID}/cancel`)?.id).toBe(ID);
    expect(matchSnapshotTarget('POST', `/api/payment-requests/eam/BOGUS/${ID}/pay`)).toBeNull();
  });

  it('matches PUT/PATCH/DELETE on <prefix>/<id>', () => {
    expect(matchSnapshotTarget('PUT', `/api/parties/${ID}`)?.entry.prefix).toBe('parties');
    expect(matchSnapshotTarget('DELETE', `/api/coa/${ID}`)?.id).toBe(ID);
    expect(matchSnapshotTarget('PATCH', `/api/journals/${ID}/cancel?x=1`)?.entry.prefix).toBe('journals');
  });

  it('matches POST only on <prefix>/<id>/<action>', () => {
    expect(matchSnapshotTarget('POST', `/api/sales/invoices/${ID}/cancel`)?.entry.prefix).toBe('sales/invoices');
    expect(matchSnapshotTarget('POST', `/api/fiscal-years/${ID}/close`)?.id).toBe(ID);
    expect(matchSnapshotTarget('POST', '/api/sales/invoices')).toBeNull();
    expect(matchSnapshotTarget('POST', `/api/parties/${ID}`)).toBeNull();
  });

  it('prefers the longest prefix and handles nested routes', () => {
    expect(matchSnapshotTarget('PUT', `/api/inventory/items/${ID}`)?.entry.prefix).toBe('inventory/items');
    expect(matchSnapshotTarget('PUT', `/api/tax/config/${ID}`)?.entry.prefix).toBe('tax/config');
    expect(matchSnapshotTarget('PUT', `/api/purchase/invoices/${ID}`)?.entry.prefix).toBe('purchase/invoices');
    // A production run edit or cancel keeps the run header (E7-R14); drafts keep their own entry.
    expect(matchSnapshotTarget('PUT', `/api/inventory/production-runs/${ID}`)?.entry.prefix).toBe('inventory/production-runs');
    expect(matchSnapshotTarget('PUT', `/api/inventory/production-runs/${ID}/cancel`)?.entry.prefix).toBe('inventory/production-runs');
    expect(matchSnapshotTarget('POST', `/api/inventory/production-runs/drafts/${ID}/post`)?.entry.prefix).toBe('inventory/production-runs/drafts');
    // The employee of a posted cash book row (E8-R11): the row itself, not a draft with that id.
    expect(matchSnapshotTarget('PATCH', `/api/cash-book-drafts/rows/${ID}/employee`)?.entry.prefix).toBe('cash-book-drafts/rows');
    // An opening balance of an employee advance, not a payment request called "advances".
    expect(matchSnapshotTarget('POST', `/api/payment-requests/advances/openings/${ID}/cancel`)?.entry.prefix).toBe('payment-requests/advances/openings');
  });

  it('skips non-uuid ids, unknown routes, reads and deep paths', () => {
    expect(matchSnapshotTarget('PUT', '/api/users/me/password')).toBeNull();
    expect(matchSnapshotTarget('POST', `/api/customer-deposits/apply/${ID}/cancel`)).toBeNull();
    expect(matchSnapshotTarget('PUT', `/api/warehouses/${ID}`)).toBeNull();
    expect(matchSnapshotTarget('GET', `/api/parties/${ID}`)).toBeNull();
    expect(matchSnapshotTarget('PUT', `/api/parties/${ID}/a/b`)).toBeNull();
  });

  it('takes a deeper path only when the entry names it (nestedActions)', () => {
    expect(matchSnapshotTarget('POST', `/api/fixed-assets/${ID}/dispose`)?.id).toBe(ID);
    expect(matchSnapshotTarget('POST', `/api/fixed-assets/${ID}/dispose/cancel`)).toMatchObject({ entry: { prefix: 'fixed-assets' }, id: ID });
    expect(matchSnapshotTarget('POST', `/api/fixed-assets/${ID}/dispose/cancel/x`)).toBeNull();
    expect(matchSnapshotTarget('POST', `/api/fixed-assets/${ID}/depreciation/${ID}/cancel`)).toBeNull();
    expect(matchSnapshotTarget('POST', `/api/fixed-assets/not-a-uuid/dispose/cancel`)).toBeNull();
  });

  it('handles singleton company settings', () => {
    expect(matchSnapshotTarget('PUT', '/api/settings/company')).toMatchObject({ id: null });
    expect(matchSnapshotTarget('POST', '/api/settings/company/onboarding')).toBeNull();
  });

  it('covers every required document/master prefix', () => {
    const prefixes = DEFAULT_SNAPSHOT_REGISTRY.map((e) => e.prefix);
    for (const p of [
      'sales/invoices', 'purchase/invoices', 'payments', 'customer-deposits', 'vendor-deposits',
      'journals', 'purchase-orders', 'goods-receipts', 'delivery-orders', 'sales-orders', 'quotations',
      'parties', 'inventory/items', 'coa', 'users', 'roles', 'settings/company', 'tax/config',
      'fiscal-years', 'fixed-assets',
    ]) {
      expect(prefixes).toContain(p);
    }
  });
});

describe('delivery note snapshot', () => {
  it('keeps the old lines, since a full edit (PUT) replaces them', async () => {
    const before = { id: ID, doNumber: 'SJ-1', items: [{ itemName: 'Beras', quantity: '10000' }] };
    models.deliveryOrder.findUnique.mockResolvedValue(before);
    const res = await captureBeforeSnapshot('PUT', `/api/delivery-orders/${ID}`);
    expect(models.deliveryOrder.findUnique).toHaveBeenCalledWith({ where: { id: ID }, include: { items: true } });
    expect(res?.snapshot).toEqual(before);
  });
});

describe('stock count draft snapshot', () => {
  it('keeps the old lines, since a change replaces the ones it names', async () => {
    const before = { id: ID, draftNumber: 'DSO-1', version: 2, items: [{ actualStock: '7' }] };
    models.stockOpnameDraft.findUnique.mockResolvedValue(before);
    const res = await captureBeforeSnapshot('PATCH', `/api/stock-opname/drafts/${ID}`);
    expect(models.stockOpnameDraft.findUnique).toHaveBeenCalledWith({ where: { id: ID }, include: { items: true } });
    expect(res?.snapshot).toEqual(before);
  });
});

describe('fixed asset disposal cancel snapshot', () => {
  it('keeps the disposal columns, since the cancel empties them', async () => {
    const before = { id: ID, status: 'Disposed', disposalKind: 'LOST', disposalNotes: 'Hilang di gudang', buyerPartyId: null, proceedsAccountId: null };
    models.fixedAsset.findUnique.mockResolvedValue(before);
    expect((await captureBeforeSnapshot('POST', `/api/fixed-assets/${ID}/dispose/cancel`))?.snapshot).toEqual(before);
  });
});

describe('captureBeforeSnapshot (mocked loaders)', () => {
  const reg = (load: SnapshotEntry['load']): SnapshotEntry[] => [{ prefix: 'users', load }];

  it('returns the redacted, JSON-plain snapshot', async () => {
    const load = vi.fn().mockResolvedValue({ id: ID, username: 'a', passwordHash: 'h', at: new Date(0) });
    const res = await captureBeforeSnapshot('PUT', `/api/users/${ID}`, reg(load));
    expect(load).toHaveBeenCalledWith(ID);
    expect(res).toEqual({
      id: ID,
      snapshot: { id: ID, username: 'a', passwordHash: REDACTED, at: '1970-01-01T00:00:00.000Z' },
    });
  });

  it('does not call loaders for unmatched routes', async () => {
    const load = vi.fn();
    expect(await captureBeforeSnapshot('PUT', '/api/users/me/password', reg(load))).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('swallows loader errors and missing rows', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('db down'));
    expect(await captureBeforeSnapshot('PUT', `/api/users/${ID}`, reg(failing))).toBeNull();
    expect(await captureBeforeSnapshot('PUT', `/api/users/${ID}`, reg(vi.fn().mockResolvedValue(null)))).toBeNull();
  });

  it('skips slow loaders after the timeout', async () => {
    const slow = vi.fn(() => new Promise((r) => setTimeout(() => r({ id: ID }), 200)));
    expect(await captureBeforeSnapshot('PUT', `/api/users/${ID}`, reg(slow), 20)).toBeNull();
  });
});
