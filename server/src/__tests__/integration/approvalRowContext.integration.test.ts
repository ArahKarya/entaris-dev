/**
 * What an approver reads before deciding (UI/UX 43 and 44), through the real routes on fixtures in a
 * rollback transaction, fiscal year 2641: the list tells requests of one type apart by their party, an
 * edit of a production run shows every field it changes, and an AIRA request that changes a record is
 * shown next to what the record holds now, only to a reader who may open that record.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});
vi.mock('../../services/telegramService', () => ({ isPersonalTelegramOn: async () => false, pushTelegram: async () => undefined, pushTelegramToUser: async () => undefined }));

import audit from '../../routes/audit';
import approvals from '../../routes/approvals';
import type { ApprovalComparison } from '../../services/approvalEditRequests';
import { queueEditApproval } from '../../services/approvalEditRequests';
import { submitProductionRunInTx, type SubmitProductionRunInput } from '../../services/productionRunSubmit';
import { prisma } from '../../lib/prisma';
import { inRollback } from '../helpers/mcpHarness';
import { createProductionWorld, seedWorldStock, worldDate } from '../helpers/productionFixture';
import { createCapUser } from '../helpers/rbacFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const YEAR = 2641;
const READS_ALL = ['approval.view_all', 'approval.decide'];
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const fiscalYear = (tx: Tx) => tx.fiscalYear.create({ data: { name: `FY-UJI-${tag()}`, startDate: new Date('2641-01-01T00:00:00.000Z'), endDate: new Date('2641-12-31T00:00:00.000Z') } });
const it2 = (name: string, fn: (tx: Tx) => Promise<void>) => it(name, () => inRollback(state, fn), 120_000);

d('what an approver reads', () => {
  it2('an edited production run lists notes, reference, shift, machine and downtime beside the old ones', async (tx) => {
    const w = await createProductionWorld(tx, YEAR);
    const machine = await tx.machine.create({ data: { code: `IT-S14B-${tag()}`, name: 'Huller uji', idealRatePerHour: 1000 } });
    await seedWorldStock(tx, w, 'gkp', 2_000, 5_000);
    const body: SubmitProductionRunInput = {
      date: worldDate(w), warehouseId: w.warehouseA.id, inputs: [{ itemId: w.items.gkp.id, quantity: 1_000 }], outputs: [{ itemId: w.items.beras.id, quantity: 650 }],
      costs: [w.standards.konversi], shift: 'Pagi', notes: 'awal', runMachines: [{ machineId: machine.id }],
      downtimes: [{ machineId: machine.id, category: 'Breakdown', reason: 'sabuk putus', durationMin: 30 }],
    };
    const run = (await submitProductionRunInTx(tx, body, w.userId))!;
    const ask = async (over: Partial<SubmitProductionRunInput>) => {
      await tx.approvalRequest.deleteMany({ where: { documentId: run.id } });
      const edited = { ...body, ...over };
      const queued = await queueEditApproval(prisma, { documentType: 'ProductionRunEdit', targetId: run.id, body: { ...edited }, rawBody: edited, userId: w.userId });
      expect(queued).toMatchObject({ ok: true });
      const request = await tx.approvalRequest.findFirstOrThrow({ where: { documentId: run.id } });
      const boss = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit', production: 'view' } });
      const res = await callRoute(approvals, 'get', '/requests/:id/context', { ...boss, params: { id: request.id } });
      expect(res.status).toBe(200);
      const comparison = (res.body as { comparison: ApprovalComparison }).comparison;
      return Object.fromEntries(comparison.sections.flatMap((s) => s.rows).filter((r) => r.changed).map((r) => [r.key ?? r.label, [r.before, r.after]]));
    };

    expect(await ask({})).toEqual({});
    expect(await ask({ shift: 'Malam', notes: 'koreksi', referenceNumber: 'REF-7', runMachines: [], downtimes: [{ category: 'Setup', durationMin: 12.5 }] })).toEqual({
      notes: ['awal', 'koreksi'],
      referenceNumber: [null, 'REF-7'],
      shift: ['Pagi', 'Malam'],
      machines: [`${machine.code} Huller uji`, null],
      downtimes: [`Breakdown 30 menit, ${machine.code} Huller uji, sabuk putus`, 'Setup 12,5 menit'],
    });
  });

  it2('the list names the party, and an AIRA change stands beside the present value for who may see the record', async (tx) => {
    const staff = await createCapUser(tx, [], { perms: { approvals: 'edit' } });
    const boss = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit', parties: 'view' } });
    const stranger = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit' } });
    const party = await tx.party.create({ data: { name: `Toko Uji ${tag()}`, partyType: 'Customer', phone: '0811', isWapu: false } });
    const make = (documentType: string, payload: object) => tx.approvalRequest.create({ data: { documentType, payload, requestedBy: staff.userId, status: 'Pending', amount: 1 } });
    const invoice = await make('PurchaseInvoice', { partyId: party.id, date: '2641-02-03' });
    const change = await make('ai_tool:party_update', { tool: 'party_update', args: { id: party.id, phone: '0822', address: 'Jl. Baru', isWapu: true, openingOutstanding: 5 } });

    const list = await callRoute(approvals, 'get', '/requests', { ...boss, query: { status: 'Pending' } });
    const row = (list.body as { id: string; partyName?: string }[]).find((r) => r.id === invoice.id);
    expect(row?.partyName).toBe(party.name);

    const presentFor = async (user: typeof boss, id = change.id) =>
      ((await callRoute(approvals, 'get', '/requests/:id/context', { ...user, params: { id } })).body as { present: object }).present;
    // Only arguments of the tool: what it cannot change is not told.
    expect(await presentFor(boss)).toEqual({ phone: '0811', address: '', isWapu: 'tidak' });
    expect(await presentFor(stranger)).toEqual({});
    expect(await presentFor(boss, invoice.id)).toEqual({});
    await tx.approvalRequest.update({ where: { id: change.id }, data: { status: 'Approved' } });
    expect(await presentFor(boss)).toEqual({});
  });

  it2('a request about an existing document tells its date, not the day it was asked (43)', async (tx) => {
    const staff = await createCapUser(tx, [], { perms: { approvals: 'edit' } });
    const boss = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit' } });
    const party = await tx.party.create({ data: { name: `CV Uji ${tag()}`, partyType: 'Supplier' } });
    const po = await tx.purchaseOrder.create({ data: { poNumber: `PO-UJI-${tag()}`, date: new Date('2641-02-03T00:00:00.000Z'), partyId: party.id, createdBy: staff.userId, fiscalYearId: (await fiscalYear(tx)).id } });
    const request = await tx.approvalRequest.create({ data: { documentType: 'PurchaseOrder', documentId: po.id, requestedBy: staff.userId, status: 'Pending', amount: 1 } });
    const rowFor = async (user: typeof boss) => {
      const list = await callRoute(approvals, 'get', '/requests', { ...user, query: { status: 'Pending' } });
      return (list.body as { id: string; partyName?: string; documentDate?: string }[]).find((r) => r.id === request.id);
    };
    expect(await rowFor(boss)).toMatchObject({ partyName: party.name, documentDate: '2641-02-03' });
    // The requester has no right on orders: neither the party nor the date.
    const own = await rowFor(staff);
    expect(own).toBeDefined();
    expect([own?.partyName, own?.documentDate]).toEqual([undefined, undefined]);
  });

  it2('a waiting sample note names its type and the account its cost goes to; a sales note does not (screen check M4)', async (tx) => {
    const staff = await createCapUser(tx, [], { perms: { approvals: 'edit' } });
    const boss = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit' } });
    const make = (noteType: string) => tx.approvalRequest.create({
      data: { documentType: 'DeliveryOrder', requestedBy: staff.userId, status: 'Pending', amount: 1000, payload: { noteType, date: '2641-02-03', items: [] } },
    });
    const [sample, sale] = [await make('SAMPLE'), await make('SALES')];
    const mapped = await tx.systemAccountMapping.findFirst({ where: { role: 'SAMPLE_EXPENSE' }, orderBy: { sortOrder: 'asc' }, select: { account: { select: { accountNumber: true, name: true } } } });
    const list = await callRoute(approvals, 'get', '/requests', { ...boss, query: { status: 'Pending' } });
    const rows = list.body as { id: string; noteCost?: unknown }[];
    expect(rows.find((r) => r.id === sample.id)?.noteCost).toEqual({ noteType: 'SAMPLE', account: mapped?.account ?? null });
    expect(rows.find((r) => r.id === sale.id)?.noteCost).toBeUndefined();
    const one = await callRoute(approvals, 'get', '/requests/:id', { ...boss, params: { id: sample.id } });
    expect((one.body as { noteCost?: unknown }).noteCost).toEqual({ noteType: 'SAMPLE', account: mapped?.account ?? null });
  });

  it2('an AIRA change of the lines stands beside the present lines (44)', async (tx) => {
    const boss = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit', sales_order: 'view' } });
    const stranger = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit' } });
    const party = await tx.party.create({ data: { name: `Toko Uji ${tag()}`, partyType: 'Customer' } });
    const so = await tx.salesOrder.create({
      data: {
        soNumber: `SO-UJI-${tag()}`, date: new Date('2641-02-03T00:00:00.000Z'), partyId: party.id, createdBy: boss.userId, fiscalYearId: (await fiscalYear(tx)).id,
        subtotal: 110_000, grandTotal: 110_000,
        items: { create: [{ itemName: 'Beras', quantity: 10, unit: 'Kg', rate: 10_000, amount: 100_000 }, { itemName: 'Dedak', quantity: 5, unit: 'Kg', rate: 2_000, amount: 10_000 }] },
      },
    });
    const items = [{ itemName: 'Beras', quantity: 10, unit: 'Kg', rate: 1_000 }, { itemName: 'Dedak', quantity: '5', unit: 'Kg', rate: 2_000, discount: 0 }];
    const request = await tx.approvalRequest.create({
      data: { documentType: 'ai_tool:so_update', payload: { tool: 'so_update', args: { id: so.id, items } }, requestedBy: boss.userId, status: 'Pending' },
    });
    const comparisonFor = async (user: typeof boss) =>
      ((await callRoute(approvals, 'get', '/requests/:id/context', { ...user, params: { id: request.id } })).body as { lineComparison: { lines?: { now: { nama?: string }[]; next: object[] }; notCompared: string[] } }).lineComparison;
    const seen = await comparisonFor(boss);
    expect(seen.notCompared).toEqual([]);
    expect([...seen.lines!.now].sort((a, b) => a.nama!.localeCompare(b.nama!))).toEqual([
      { nama: 'Beras', qty: '10', satuan: 'Kg', harga: '10000.00', differs: true },
      { nama: 'Dedak', qty: '5', satuan: 'Kg', harga: '2000.00' },
    ]);
    expect(seen.lines!.next).toEqual([
      { nama: 'Beras', qty: '10', satuan: 'Kg', harga: '1000.00', differs: true },
      { nama: 'Dedak', qty: '5', satuan: 'Kg', harga: '2000.00' },
    ]);
    expect(await comparisonFor(stranger)).toEqual({ notCompared: ['items'] });
    // The request does not name the PPh, so the route keeps it: not shown as a change.
    await tx.salesOrderItem.updateMany({ where: { salesOrderId: so.id, itemName: 'Dedak' }, data: { pphPct: 2 } });
    const { now, next } = (await comparisonFor(boss)).lines!;
    for (const side of [now, next]) expect(side).toContainEqual({ nama: 'Dedak', qty: '5', satuan: 'Kg', harga: '2000.00', pph: '2' });
  });

  it2('the lines of a Surat Jalan show their price; one sent without a price keeps the present one', async (tx) => {
    const boss = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit', delivery_order: 'view' } });
    const party = await tx.party.create({ data: { name: `Toko Uji ${tag()}`, partyType: 'Customer' } });
    const note = await tx.deliveryOrder.create({
      data: {
        doNumber: `SJ-UJI-${tag()}`, date: new Date('2641-02-03T00:00:00.000Z'), partyId: party.id, createdBy: boss.userId, fiscalYearId: (await fiscalYear(tx)).id,
        items: { create: [{ itemName: 'Beras', quantity: 10, unit: 'Kg', price: 12_000, priceDiscount: 5, priceTaxPct: 11 }] },
      },
    });
    const comparisonOf = async (price: object) => {
      const items = [{ itemName: 'Beras', quantity: 8, unit: 'Kg', ...price }];
      const request = await tx.approvalRequest.create({
        data: { documentType: 'ai_tool:do_update', payload: { tool: 'do_update', args: { id: note.id, items } }, requestedBy: boss.userId, status: 'Pending' },
      });
      const { body } = await callRoute(approvals, 'get', '/requests/:id/context', { ...boss, params: { id: request.id } });
      return (body as { lineComparison: { lines: { now: object[]; next: object[] } } }).lineComparison.lines;
    };
    const kept = { harga: '12000.00', diskon: '5', ppn: '11' };
    const { now, next } = await comparisonOf({});
    expect(now).toEqual([{ nama: 'Beras', qty: '10', satuan: 'Kg', ...kept, differs: true }]);
    expect(next).toEqual([{ nama: 'Beras', qty: '8', satuan: 'Kg', ...kept, differs: true }]);
    expect((await comparisonOf({ price: 9_000 })).next).toEqual([{ nama: 'Beras', qty: '8', satuan: 'Kg', harga: '9000.00', differs: true }]);
  });

  it2('a Surat Jalan line keeps the price of the line the route pairs it with, and a new line has none', async (tx) => {
    const boss = await createCapUser(tx, READS_ALL, { perms: { approvals: 'edit', delivery_order: 'view' } });
    const party = await tx.party.create({ data: { name: `Toko Uji ${tag()}`, partyType: 'Customer' } });
    const [a, b] = [await tx.warehouse.create({ data: { code: `UJA${tag()}`, name: 'Gudang A' } }), await tx.warehouse.create({ data: { code: `UJB${tag()}`, name: 'Gudang B' } })];
    const note = await tx.deliveryOrder.create({
      data: {
        doNumber: `SJ-UJI-${tag()}`, date: new Date('2641-02-03T00:00:00.000Z'), partyId: party.id, createdBy: boss.userId, fiscalYearId: (await fiscalYear(tx)).id,
        items: { create: [{ itemName: 'Ongkos', quantity: 1, unit: 'Ls', price: 50_000 }, { itemName: 'Beras', quantity: 10, unit: 'Kg', warehouseId: a.id, price: 12_000 }] },
      },
    });
    const items = [
      { itemName: 'Ongkos', quantity: 1, unit: 'Ls' }, { itemName: 'Palet', quantity: 2, unit: 'Ls' },
      { itemName: 'Beras', quantity: 10, unit: 'Kg', warehouseId: b.id }, { itemName: 'Beras', quantity: 5, unit: 'Kg', warehouseId: b.id },
    ];
    const request = await tx.approvalRequest.create({
      data: { documentType: 'ai_tool:do_update', payload: { tool: 'do_update', args: { id: note.id, items } }, requestedBy: boss.userId, status: 'Pending' },
    });
    const { body } = await callRoute(approvals, 'get', '/requests/:id/context', { ...boss, params: { id: request.id } });
    const { next } = (body as { lineComparison: { lines: { next: object[] } } }).lineComparison.lines;
    expect(next).toEqual([
      { nama: 'Ongkos', qty: '1', satuan: 'Ls', harga: '50000.00' },
      { nama: 'Palet', qty: '2', satuan: 'Ls', differs: true },
      { nama: 'Beras', qty: '10', satuan: 'Kg', harga: '12000.00', gudang: 'Gudang B', differs: true },
      { nama: 'Beras', qty: '5', satuan: 'Kg', gudang: 'Gudang B', differs: true },
    ]);
  });

  it2('the audit trail finds a row by the number of its document (45)', async (tx) => {
    const { userId } = await createCapUser(tx, []);
    const number = `PI-UJI-${tag()}`;
    const make = (newValues: object, oldValues?: object) => tx.auditLog.create({ data: { userId, action: 'APPROVE', entityType: 'approvals', entityId: 'x', newValues, oldValues } });
    const ids = [(await make({ documentNumber: number })).id, (await make({ message: 'ok' }, { invoiceNumber: number })).id];
    await make({ notes: number });
    const found = await callRoute(audit, 'get', '/', { userId, query: { search: number.toLowerCase(), userId } });
    expect((found.body as { data: { id: string }[] }).data.map((r) => r.id).sort()).toEqual([...ids].sort());
  });
});
