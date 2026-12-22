import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/prisma', () => ({ prisma: {} }));

import { Prisma } from '@prisma/client';
import { CreateProjectGuaranteeSchema, SettleProjectGuaranteeSchema } from '../../../utils/schemas';
import { sourceKeys } from '../../ledger/journalSource';
import { recomputeGuaranteeStatusInTx } from '../guaranteePosting';

const ACC = '3f2b8c1e-0a4d-4a53-9c58-6b1f0f1f7a01';
const DECIMALS = 'Jumlah uang jaminan paling banyak 2 angka desimal.';
const settle = (body: Record<string, unknown>) => SettleProjectGuaranteeSchema.safeParse({ date: '2026-03-01', returnAccountId: ACC, ...body });
const firstMessage = (r: ReturnType<typeof settle>) => (r.success ? null : r.error.issues[0].message);

describe('guarantee schemas (E8-R7)', () => {
  it('take at most 2 decimals on deposit and settlement', () => {
    const create = (amount: number) => CreateProjectGuaranteeSchema.safeParse({
      date: '2026-03-01', partyId: ACC, guaranteeType: 'Penawaran', projectName: 'Proyek', amount, accountId: ACC,
    });
    expect(create(99_999_999.99).success).toBe(true);
    const bad = create(0.005);
    expect(bad.success ? null : bad.error.issues[0].message).toBe(DECIMALS);
    expect(settle({ returnAmount: 1_000_000_000_000.01 }).success).toBe(true);
    expect(settle({ returnAmount: '100000000.01' }).success).toBe(true);
    expect(firstMessage(settle({ returnAmount: 1.001 }))).toBe(DECIMALS);
    expect(firstMessage(settle({ returnAmount: 1, forfeitAmount: 0.1 + 0.2 }))).toBe(DECIMALS);
  });

  it('take a cash account for a deposit, and none for a guarantee already in the ledger', () => {
    const create = (over: Record<string, unknown>) => {
      const r = CreateProjectGuaranteeSchema.safeParse({
        date: '2026-03-01', partyId: ACC, guaranteeType: 'Penawaran', projectName: 'Proyek', amount: 1, ...over,
      });
      return r.success ? null : r.error.issues[0].message;
    };
    expect(create({ accountId: ACC })).toBeNull();
    expect(create({ accountId: ACC, registerOnly: false })).toBeNull();
    for (const over of [{}, { accountId: '' }, { accountId: null, registerOnly: false }, { accountId: 'x' }]) {
      expect(create(over)).toBe('Akun sumber dana wajib dipilih.');
    }
    for (const over of [{}, { accountId: '' }, { accountId: null }]) expect(create({ ...over, registerOnly: true })).toBeNull();
    expect(create({ accountId: ACC, registerOnly: true })).toBe('Jaminan yang sudah ada di buku besar dicatat tanpa akun kas/bank.');
  });

  it('take a real calendar day only', () => {
    expect(firstMessage(settle({ date: '2026-02-30', returnAmount: 1 }))).toBe('Format tanggal harus YYYY-MM-DD.');
    expect(firstMessage(settle({ date: '', returnAmount: 1 }))).toBe('Format tanggal harus YYYY-MM-DD.');
  });

  it('take a real calendar day or nothing as the expected return date', () => {
    const create = (extra: Record<string, unknown>) => CreateProjectGuaranteeSchema.safeParse({
      date: '2026-03-01', partyId: ACC, guaranteeType: 'Penawaran', projectName: 'Proyek', amount: 1, accountId: ACC, ...extra,
    });
    for (const expectedReturnDate of ['31/12/2026', '2026-13-01', '2026-02-30']) {
      const bad = create({ expectedReturnDate });
      expect(bad.success ? null : bad.error.issues[0]).toMatchObject({ path: ['expectedReturnDate'], message: 'Format tanggal harus YYYY-MM-DD.' });
    }
    expect(create({ expectedReturnDate: '2026-12-31' }).data?.expectedReturnDate).toBe('2026-12-31');
    expect(create({ expectedReturnDate: '' }).data?.expectedReturnDate).toBeNull();
    expect(create({ expectedReturnDate: null }).data?.expectedReturnDate).toBeNull();
    expect(create({}).success).toBe(true);
  });

  it('accept roundRemainder alone, but not an empty settlement', () => {
    expect(settle({ roundRemainder: true }).success).toBe(true);
    expect(firstMessage(settle({}))).toBe('Masukkan jumlah dikembalikan atau hangus minimal salah satu.');
    expect(firstMessage(settle({ roundRemainder: false }))).toBe('Masukkan jumlah dikembalikan atau hangus minimal salah satu.');
  });
});

describe('recomputeGuaranteeStatusInTx', () => {
  async function recompute(status: string, amount: string, settled: Array<[string, string]>) {
    const update = vi.fn();
    const tx = {
      projectGuarantee: {
        findUniqueOrThrow: vi.fn(async () => ({
          amount: new Prisma.Decimal(amount), status,
          settlements: settled.map(([r, f]) => ({ returnAmount: new Prisma.Decimal(r), forfeitAmount: new Prisma.Decimal(f) })),
        })),
        update,
      },
    };
    const r = await recomputeGuaranteeStatusInTx(tx as never, 'g1');
    return { status: r.status, outstanding: r.outstanding.toFixed(2), written: update.mock.calls.map((c) => c[0].data.status) };
  }

  it('is Selesai only when nothing remains; one cent keeps or reopens Disetor', async () => {
    expect(await recompute('Disetor', '100.00', [['60', '40']])).toEqual({ status: 'Selesai', outstanding: '0.00', written: ['Selesai'] });
    expect(await recompute('Disetor', '100.00', [['99.99', '0']])).toEqual({ status: 'Disetor', outstanding: '0.01', written: [] });
    expect(await recompute('Selesai', '100.00', [['99.99', '0']])).toEqual({ status: 'Disetor', outstanding: '0.01', written: ['Disetor'] });
  });

  it('leaves an old over-settled guarantee Selesai and a cancelled deposit Dibatalkan', async () => {
    expect(await recompute('Selesai', '100.00', [['100.01', '0']])).toEqual({ status: 'Selesai', outstanding: '-0.01', written: [] });
    expect(await recompute('Dibatalkan', '100.00', [])).toEqual({ status: 'Dibatalkan', outstanding: '100.00', written: [] });
  });
});

it('guarantee source keys', () => {
  expect(sourceKeys.guarantee('g1')).toBe('GUARANTEE:g1');
  expect(sourceKeys.guaranteeSettlement('s1')).toBe('GUARANTEE_SETTLEMENT:s1');
});
