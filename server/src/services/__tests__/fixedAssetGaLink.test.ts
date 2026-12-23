import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { translateMessage } from '../../i18n/translateMessage';
import { GA_ASSET_HAS_ACTIVE_FIXED_ASSET, assertGaStatusAllowed, isGaAssetLinkConflict, resolveGaAssetLink } from '../fixedAssetGaLink';

function mockDb(opts: { gaAsset?: { id: string } | null; taken?: { assetNumber: string; name: string } | null }) {
  return {
    gaAsset: { findUnique: vi.fn().mockResolvedValue(opts.gaAsset ?? null) },
    fixedAsset: { findFirst: vi.fn().mockResolvedValue(opts.taken ?? null) },
  };
}

describe('resolveGaAssetLink', () => {
  it('leaves the link unchanged when the field is absent', async () => {
    const db = mockDb({});
    expect(await resolveGaAssetLink(db as never, undefined)).toEqual({ ok: true, gaAssetId: undefined });
    expect(db.gaAsset.findUnique).not.toHaveBeenCalled();
  });

  it('unlinks on null or empty string', async () => {
    const db = mockDb({});
    expect(await resolveGaAssetLink(db as never, null)).toEqual({ ok: true, gaAssetId: null });
    expect(await resolveGaAssetLink(db as never, '  ')).toEqual({ ok: true, gaAssetId: null });
  });

  it('rejects an unknown EAM asset', async () => {
    const db = mockDb({ gaAsset: null });
    const r = await resolveGaAssetLink(db as never, 'ga-x');
    expect(r).toMatchObject({ ok: false, status: 400 });
  });

  it('rejects an EAM asset already linked to another fixed asset with an Indonesian message', async () => {
    const db = mockDb({ gaAsset: { id: 'ga1' }, taken: { assetNumber: 'FA-0007', name: 'Hilux' } });
    const r = await resolveGaAssetLink(db as never, 'ga1', 'fa-self');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(409);
      expect(r.error).toContain('FA-0007');
      expect(r.error).toContain('sudah ditautkan');
    }
    expect(db.fixedAsset.findFirst).toHaveBeenCalledWith({
      where: { gaAssetId: 'ga1', id: { not: 'fa-self' } },
      select: { assetNumber: true, name: true },
    });
  });

  it('accepts a free EAM asset', async () => {
    const db = mockDb({ gaAsset: { id: 'ga1' } });
    expect(await resolveGaAssetLink(db as never, 'ga1')).toEqual({ ok: true, gaAssetId: 'ga1' });
    expect(db.fixedAsset.findFirst).toHaveBeenCalledWith({
      where: { gaAssetId: 'ga1' },
      select: { assetNumber: true, name: true },
    });
  });
});

describe('isGaAssetLinkConflict', () => {
  const p2002 = (meta: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x', meta });

  it('detects the unique gaAssetId violation', () => {
    expect(isGaAssetLinkConflict(p2002({ target: ['ga_asset_id'] }))).toBe(true);
    expect(isGaAssetLinkConflict(p2002({ target: 'fixed_assets_ga_asset_id_key' }))).toBe(true);
  });

  it('ignores other unique violations and other errors', () => {
    expect(isGaAssetLinkConflict(p2002({ target: ['asset_number'] }))).toBe(false);
    expect(isGaAssetLinkConflict(new Error('x'))).toBe(false);
  });
});

describe('assertGaStatusAllowed', () => {
  const dbWith = (rows: Array<{ code: string; assetNumber: string; status: string }>) => ({ $queryRaw: vi.fn().mockResolvedValue(rows) });

  it('only looks at the fixed assets for RETIRED and LOST', async () => {
    const db = dbWith([]);
    for (const status of [undefined, 'ACTIVE', 'IN_REPAIR']) await assertGaStatusAllowed(db as never, ['ga1'], status);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    await assertGaStatusAllowed(db as never, ['ga1'], 'LOST');
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('passes when every linked fixed asset is disposed of, and names at most five otherwise', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ code: `KND-${i}`, assetNumber: `FA-${i}`, status: i === 0 ? 'Disposed' : 'Active' }));
    await expect(assertGaStatusAllowed(dbWith(rows.slice(0, 1)) as never, ['ga'], 'RETIRED')).resolves.toBeUndefined();
    const error = await assertGaStatusAllowed(dbWith(rows) as never, ['ga'], 'RETIRED').catch((e) => e);
    expect(error).toMatchObject({ code: GA_ASSET_HAS_ACTIVE_FIXED_ASSET, status: 400 });
    expect(error.message).toContain('KND-1, KND-2, KND-3, KND-4, KND-5 (+1)');
    expect(error.message).not.toContain('KND-0');
    expect(translateMessage(error.message, 'en')).toContain('(FA-1, FA-2, FA-3, FA-4, FA-5 (+1))');
  });
});
