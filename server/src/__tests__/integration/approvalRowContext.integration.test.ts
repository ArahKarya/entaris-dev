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
