// GET /parties/dashboard per side (E5-R3 acceptance, PR-5.10): a Both party with a 30 jt payable and
// a 20 jt receivable adds 30 jt to totalHutang and 20 jt to totalPiutang, and appears in each top
// list with that side's amount only. The aging blocks come from the aging reconstruction (PR-9.A3):
// mocked here, their totals are the GL with the adjustments and the GL difference beside the buckets.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Prisma } from '@prisma/client';

const { prismaMock, agingAsOf } = vi.hoisted(() => {
  const mock = {
    party: { findMany: vi.fn() },
    payment: { findMany: vi.fn() },
    $transaction: vi.fn(),
  };
  return { prismaMock: mock, agingAsOf: vi.fn() };
});
vi.mock('../../lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('../../services/reports/agingAsOf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/reports/agingAsOf')>()),
  agingAsOf,
}));
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../middleware/auth', () => ({
  requireCap: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import partiesRouter from '../parties';
import { ageFrom, assembleAging, type AgingSide } from '../../services/reports/agingAsOf';

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/parties', partiesRouter);
  await new Promise<void>((r) => {
    server = app.listen(0, () => r());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});

const d = (v: string) => new Prisma.Decimal(v);
const party = (id: string, partyType: string, receivable: string, payable: string) => ({
  id, name: `Mitra ${id}`, partyType, isActive: true,
  outstandingAmount: d(receivable).plus(d(payable)),
  receivableOutstanding: d(receivable),
  payableOutstanding: d(payable),
  depositBalance: d('0'),
  customerDepositBalance: d('0'),
});

const TODAY = '2026-12-22';

/** Receivable: one invoice 6 jt aged 30 days, a manual journal +1 jt, GL 6.5 jt (difference -0.5 jt). */
function aging(side: AgingSide) {
  if (side === 'PAYABLE') {
    return assembleAging({ side, asOf: TODAY, documents: [], openings: [], adjustments: new Map(), gl: new Map(), names: new Map() });
  }
  const document = {
    id: 'si-1', number: 'SI-1', partyId: 'c', partyName: 'Mitra c', day: '2026-11-22', dueDay: null, age: ageFrom(TODAY, '2026-11-22'),
    grandTotal: d('6000000'), payments: d('0'), deposits: d('0'), returns: d('0'), adjustments: d('0'),
    outstanding: d('6000000'), storedOutstanding: d('6000000'),
  };
  return assembleAging({
    side, asOf: TODAY, documents: [document], openings: [],
    adjustments: new Map([['c', d('1000000')]]), gl: new Map([['c', d('6500000')]]), names: new Map(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.payment.findMany.mockResolvedValue([]);
  prismaMock.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prismaMock));
  agingAsOf.mockImplementation(async (_tx: unknown, side: AgingSide) => aging(side));
});

describe('GET /parties/dashboard', () => {
  it('splits a Both party per side: totalHutang 30 jt, totalPiutang 20 jt', async () => {
    prismaMock.party.findMany.mockResolvedValue([party('b', 'Both', '20000000', '30000000')]);
    const res = await fetch(`${base}/parties/dashboard`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toMatchObject({ totalCustomers: 1, totalSuppliers: 1, totalPiutang: 20_000_000, totalHutang: 30_000_000 });
    expect(body.topCustomers).toEqual([{ id: 'b', name: 'Mitra b', outstanding: 20_000_000 }]);
    expect(body.topVendors).toEqual([{ id: 'b', name: 'Mitra b', outstanding: 30_000_000 }]);
  });

  it('ranks each top list by its own side and reads the side columns', async () => {
    prismaMock.party.findMany.mockResolvedValue([
      party('c', 'Customer', '5000000', '0'),
      party('s', 'Supplier', '0', '7000000'),
      party('b', 'Both', '9000000', '1000000'),
      party('z', 'Customer', '0', '0'),
    ]);
    const body = await (await fetch(`${base}/parties/dashboard`)).json();
    expect(body.summary).toMatchObject({ totalPiutang: 14_000_000, totalHutang: 8_000_000 });
    expect(body.topCustomers.map((t: { id: string }) => t.id)).toEqual(['b', 'c']);
    expect(body.topVendors.map((t: { id: string; outstanding: number }) => [t.id, t.outstanding])).toEqual([['s', 7_000_000], ['b', 1_000_000]]);
    const select = prismaMock.party.findMany.mock.calls[0]?.[0]?.select;
    expect(select).toMatchObject({ receivableOutstanding: true, payableOutstanding: true });
  });

  it('41: reads every party, demo and inactive ones too, as the aging does; counts only active ones', async () => {
    prismaMock.party.findMany.mockResolvedValue([
      party('c', 'Customer', '10000000', '0'),
      { ...party('old', 'Customer', '5000000', '0'), isActive: false },
      { ...party('s', 'Supplier', '0', '7000000'), isDummy: true },
    ]);
    const body = await (await fetch(`${base}/parties/dashboard`)).json();
    expect(prismaMock.party.findMany.mock.calls[0]?.[0]?.where).toBeUndefined();
    expect(body.summary).toMatchObject({ totalCustomers: 1, totalSuppliers: 1, totalPiutang: 15_000_000, totalHutang: 7_000_000 });
    expect(body.topVendors.map((t: { id: string }) => t.id)).toEqual(['s']);
  });

  it('serves the aging blocks from the reconstruction: buckets, adjustments, GL difference and total = GL', async () => {
    prismaMock.party.findMany.mockResolvedValue([]);
    const body = await (await fetch(`${base}/parties/dashboard`)).json();
    expect(agingAsOf.mock.calls.map((c) => c[1])).toEqual(['RECEIVABLE', 'PAYABLE']);
    expect(body.agingPiutang).toEqual({
      current: 0, d30: 6_000_000, d60: 0, d90: 0, over90: 0, adjustments: 1_000_000, difference: -500_000, total: 6_500_000,
    });
    expect(body.agingHutang).toMatchObject({ total: 0, adjustments: 0, difference: 0 });
    expect(body.agingPiutangInvoices).toEqual([
      { id: 'si-1', invoiceNumber: 'SI-1', customerName: 'Mitra c', outstanding: 6_000_000, daysOverdue: 30, dueDate: '2026-11-22' },
    ]);
  });
});
