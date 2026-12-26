/**
 * Daily summary of what agents did, and the documents in the call history (plan step 13 PR-13.O4,
 * fixture year 2633), over HTTP to /mcp and through the real /api chain. The clock is a fixture: every
 * call moves it one minute. The two-instances test uses committed rows on separate connections; every
 * other test runs in one transaction that is rolled back.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null, block: null as string | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { runAiraSummaryJob } from '../../jobs/scheduler';
import { hashArgs, routeKeyOf } from '../../mcp/callLog';
import { AIRA_SUMMARY_TYPE, runAiraDailySummary, summaryCutoff } from '../../services/airaDailySummary';
import { invalidatePermissionCache } from '../../services/permissionService';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpAnswer, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { piServiceLine } from '../helpers/purchaseFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2633;
const DAY = `${Y}-03-10`;
const mcp = new McpHarness();
/** WIB clock of March 2633: `10 17:00:30`. */
const wib = (dayAndTime: string) => new Date(`${Y}-03-${dayAndTime.replace(' ', 'T')}+07:00`);
const setClock = (dayAndTime: string) => vi.setSystemTime(wib(dayAndTime));

beforeAll(async () => { if (hasDb) await mcp.start(); });
afterAll(async () => { if (hasDb) await mcp.stop(); });
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); setClock('10 09:00'); mcp.fault = null; });
afterEach(() => { vi.useRealTimers(); });

interface World { tx: Tx; w: PaymentFlowWorld; a: Person; b: Person; tokenA: McpToken; tokenB: McpToken }

/** Two super-admins on level Langsung, an empty call history and no summary so far. */
const world = (fn: (s: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await tx.mcpCallLog.deleteMany();
  await tx.notification.deleteMany({ where: { type: AIRA_SUMMARY_TYPE } });
  const w = await createPaymentFlowWorld(tx, Y);
  const [a, b] = [await airaAdmin(tx, 'direct'), await airaAdmin(tx, 'direct')];
  await tx.user.update({ where: { id: a.userId }, data: { fullName: 'Ani' } });
  await tx.user.update({ where: { id: b.userId }, data: { fullName: 'Budi' } });
  await fn({ tx, w, a, b, tokenA: await mcpToken(a), tokenB: await mcpToken(b) });
});

/** One call, a minute after the last one. */
async function call(token: McpToken, name: string, args: Record<string, unknown>): Promise<McpAnswer> {
  vi.setSystemTime(Date.now() + 60_000);
  return mcp.call(token, name, args);
}
async function ran(token: McpToken, name: string, args: Record<string, unknown>): Promise<any> {
  const answer = await call(token, name, args);
  expect(answer.isError, answer.text).toBe(false);
  return answer.body.data;
}
const journal = (w: PaymentFlowWorld, amount: number) => ({
  date: DAY, narration: 'IT-13O4 buka https://contoh.invalid', items: [{ accountId: w.accounts.expense.id, debit: amount, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: amount }],
});
const invoice = (w: PaymentFlowWorld, rate: number) => ({ date: DAY, partyId: w.customerA.id, items: [{ itemName: 'IT-13O4 jasa', itemType: 'service', quantity: 1, rate }] });
const receipt = (w: PaymentFlowWorld, amount: number) => ({ date: DAY, partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount });
const rp = (n: number) => `Rp ${n.toLocaleString('id-ID')}`;

/** Dedi, an Accountant on level Langsung whose documents wait for their own approval, which `a` decides on. */
async function clerk({ tx, w, a }: Pick<World, 'tx' | 'w' | 'a'>) {
  const person = await airaAccountant(tx, 'direct');
  await tx.user.update({ where: { id: person.userId }, data: { fullName: 'Dedi' } });
  const token = await mcpToken(person);
  const submit = async (tool: string, args: Record<string, unknown>) => {
    const { body } = await call(token, tool, args);
    expect(body, tool).toMatchObject({ ok: true, status: 202 });
    return body.approvalId as string;
  };
  const decide = async (id: string, verdict: 'approve' | 'reject') => expect((await mcp.api(a, 'POST', `/approvals/requests/${id}/${verdict}`, { notes: 'IT-13E1' })).body).toMatchObject({ ok: true });
  const bill = (rate: number) => submit('pi_create', { date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13O4 jasa', rate, timbanganDiterima: 1 })] });
  return { token, submit, decide, bill };
}

const summaries = (tx: Tx, p: Person) => tx.notification.findMany({ where: { userId: p.userId, type: AIRA_SUMMARY_TYPE }, orderBy: { createdAt: 'asc' } });
/** Runs the job at `dayAndTime`; the text `p` got, or null when nothing was sent. */
async function summaryAt(tx: Tx, p: Person, dayAndTime: string): Promise<string | null> {
  setClock(dayAndTime);
  const before = (await summaries(tx, p)).length;
  const sent = await runAiraDailySummary(new Date());
  const all = await summaries(tx, p);
  expect(all.length - before).toBe(sent > 0 ? 1 : 0);
  return sent > 0 ? all[all.length - 1].message : null;
}

d('Daily summary of what agents did', () => {
  it('a day of two people: counts and totals equal the documents, drafts do not count, nothing an agent wrote is repeated', world(async ({ tx, w, a, b, tokenA, tokenB }) => {
    const outsider = await airaAccountant(tx, 'direct');
    await ran(tokenA, 'si_create', invoice(w, 50_000));
    await ran(tokenA, 'si_create', invoice(w, 70_000));
    const paid = await ran(tokenA, 'pay_record', receipt(w, 50_000));
    const wrong = await ran(tokenB, 'pay_record', receipt(w, 8_000));
    await ran(tokenB, 'pay_cancel', { id: wrong.id, reason: 'IT-13O4 salah catat' });
    const entry = await ran(tokenB, 'je_create', journal(w, 2_000));
    await ran(tokenB, 'je_create', journal(w, 2_000));
    const warehouse = await tx.warehouse.create({ data: { code: `O4-${Date.now()}`, name: 'IT-13O4 gudang' } });
    const stock = await tx.account.create({ data: { name: 'IT-13O4 stok', accountNumber: `IT-13O4-${Date.now()}`, accountType: 'ASSET', rootType: 'ASSET' } });
    const item = await tx.inventoryItem.create({ data: { code: `O4-${Date.now()}`, name: 'IT-13O4 barang', unit: 'Kg', isActive: true, accountId: stock.id } });
    await ran(tokenB, 'gr_create', { date: DAY, partyId: w.supplierA.id, items: [{ inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, quantity: 10, unit: 'Kg', lockedUnitCost: 1_000 }] });
    await ran(tokenA, 'quot_create', { ...invoice(w, 999_000), validUntil: `${Y}-04-10` });
    await ran(tokenA, 'rec_create', { name: 'IT-13O4 berulang', templateType: 'journal', frequency: 'monthly', nextRunDate: `${Y}-04-10`, templateData: { narration: 'x', items: journal(w, 1).items } });

    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    const invoices = await tx.salesInvoice.aggregate({ where: { partyId: w.customerA.id, status: { not: 'Cancelled' } }, _sum: { grandTotal: true }, _count: true });
    const payments = await tx.payment.aggregate({ where: { partyId: w.customerA.id, amount: { gt: 0 } }, _sum: { amount: true }, _count: true });
    expect([invoices._count, payments._count]).toEqual([2, 2]);
    expect(text).toContain('3 Mar 17.00 s.d. 10 Mar 17.00 WIB. 7 diposting, 1 dibatalkan.');
    expect(text).toContain(`Ani: Invoice penjualan 2, ${rp(Number(invoices._sum.grandTotal))}\n`);
    expect(text).toContain(`Ani: Penerimaan dari Customer 1, ${rp(Number(payments._sum.amount) - 8_000)}\n`);
    expect(text).toContain(`Budi: Penerimaan dari Customer 1, ${rp(8_000)}\n`);
    expect(text).toContain(`Budi: Jurnal 2, ${rp(4_000)}\n`);
    expect(text).toContain('Budi: Penerimaan barang (STT) 1, nilai tidak diketahui');
    expect(text).toContain(`DIBATALKAN (1)\n- Budi: Penerimaan dari Customer 1, ${rp(8_000)}; ${wrong.paymentNumber}`);
    expect(text).toMatch(new RegExp(`MUNGKIN TERCATAT DOBEL \\(1\\)\n- 10 Mar 09\\.06 Budi: Jurnal 2 kali dengan isi sama persis \\(${entry.entryNumber}, `));
    expect(text).toMatch(/TRANSAKSI BERULANG \(1\)\n- 10 Mar \d\d\.\d\d Ani membuat template \(bulanan, berikutnya 10 Apr 2633\)/);
    expect(text).not.toMatch(/999|IT-13O4 (buka|salah|berulang|jasa)|https/);
    expect((await summaries(tx, b))[0]).toMatchObject({ message: text, isRead: false, metadata: { until: wib('10 17:00:00').toISOString(), link: expect.stringContaining('/settings?tab=agentic&summary=true') } });
    expect(await summaries(tx, outsider)).toEqual([]);

    expect(await summaryAt(tx, a, '10 17:05:00')).toBeNull(); // a second instance, a moment later
    expect(await summaryAt(tx, a, '11 17:00:30')).toBeNull(); // a day without activity

    // The call history has the same documents.
    const { body } = await mcp.api(a, 'GET', '/ai/mcp/calls?posted=true&limit=50');
    expect(body.total).toBe(8);
    const rowOf = (docId: string, tool: string) => body.data.find((r: any) => r.docId === docId && r.tool === tool);
    expect(rowOf(paid.id, 'pay_record')).toMatchObject({ docNumber: paid.paymentNumber, amount: '50000.00', mode: 'langsung', amountUnknown: false });
    expect(rowOf(wrong.id, 'pay_cancel')).toMatchObject({ docNumber: wrong.paymentNumber, amount: '8000.00' });
    expect(body.data.find((r: any) => r.tool === 'gr_create')).toMatchObject({ docNumber: expect.any(String), amount: null, amountUnknown: true });
    const csv = (await mcp.api(a, 'GET', '/ai/mcp/calls?posted=true&format=csv')).body as string;
    expect(csv.trimEnd().split('\r\n')).toHaveLength(9);
    expect(csv).toContain(`,langsung,201,${paid.paymentNumber},${paid.id},50000,`);
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.customerA.id, w.supplierA.id] });
  }), 170_000);

  it('a request a person approved counts on the day it ran; what an agent decided is listed; a 202 is not posted', world(async ({ tx, w, a, tokenA }) => {
    const clerk = await airaAccountant(tx, 'standard');
    await tx.user.update({ where: { id: clerk.userId }, data: { fullName: 'Citra' } });
    const token = await mcpToken(clerk);
    const waiting = (await call(token, 'je_create', journal(w, 3_000))).body.approvalId;
    const refused = (await call(token, 'je_create', journal(w, 4_000))).body.approvalId;
    await ran(tokenA, 'appr_reject', { id: refused, notes: 'IT-13O4 tidak perlu' });
    const direct = await airaAccountant(tx, 'direct');
    await tx.user.update({ where: { id: direct.userId }, data: { fullName: 'Dedi' } });
    expect((await call(await mcpToken(direct), 'pi_create', { date: DAY, partyId: w.supplierA.id, items: [piServiceLine(w.accounts.expense.id, { itemName: 'IT-13O4 jasa', rate: 5_000, timbanganDiterima: 1 })] })).body.status).toBe(202);

    const first = (await summaryAt(tx, a, '10 17:00:30'))!;
    expect(first).toContain('0 diposting, 0 dibatalkan');
    expect(first).toContain(`PERSETUJUAN YANG DIPUTUS AGEN (1)\n- 10 Mar 09.03 Ani menolak: Jurnal, ${rp(4_000)}, diajukan Citra`);
    expect(first).toContain('DIAJUKAN, MENUNGGU PERSETUJUAN DOKUMEN (1)\n- Dedi: Invoice pembelian 1');

    setClock('11 08:00');
    expect((await mcp.api(a, 'POST', `/approvals/requests/${waiting}/approve`, {})).body).toMatchObject({ ok: true });
    const entry = await tx.journalEntry.findFirstOrThrow({ where: { items: { some: { debit: 3_000 } }, date: { gte: new Date(`${Y}-01-01`) } } });
    expect(await summaryAt(tx, a, '11 17:00:30')).toContain(`DIPOSTING (1)\n- Citra: Jurnal 1, ${rp(3_000)}; 1 lewat persetujuan`);
    const { body } = await mcp.api(a, 'GET', '/ai/mcp/calls?posted=true');
    expect(body.data).toEqual([expect.objectContaining({ approvalId: waiting, docId: entry.id, docNumber: entry.entryNumber, amount: '3000.00', mode: 'persetujuan', decision: 'queued' })]);
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [] });
  }), 120_000);

  it('a document whose own approval was given counts on that day, once, with its value; a rejected one waits for nobody', world(async ({ tx, w, a }) => {
    const { submit, decide, bill } = await clerk({ tx, w, a });
    const first = await bill(5_000);
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain('0 diposting, 0 dibatalkan');

    setClock('11 08:00');
    await decide(first, 'approve');
    await decide(await bill(6_000), 'reject');
    const day2 = (await summaryAt(tx, a, '11 17:00:30'))!;
    expect(day2).toContain('1 diposting, 0 dibatalkan');
    expect(day2).toContain(`DIPOSTING (1)\n- Dedi: Invoice pembelian 1, ${rp(5_000)}; 1 lewat persetujuan`);
    expect(day2).not.toContain('MENUNGGU PERSETUJUAN DOKUMEN');

    // An edit posts the difference, or what was left; the approval holds the figure.
    setClock('12 08:00');
    const { documentId } = await tx.approvalRequest.findUniqueOrThrow({ where: { id: first } });
    const [line] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: documentId! } });
    await decide(await submit('pi_revise_price', { id: documentId, lines: [{ itemId: line.id, newRate: 4_200 }], reason: 'IT-13O4 harga dikoreksi' }), 'approve');
    await bill(7_000);
    const day3 = (await summaryAt(tx, a, '12 17:00:30'))!;
    expect(day3).toContain(`DIPOSTING (1)\n- Dedi: Revisi harga Invoice pembelian (selisih) 1, turun ${rp(800)}; 1 lewat persetujuan`);
    expect(day3).toContain('DIAJUKAN, MENUNGGU PERSETUJUAN DOKUMEN (1)\n- Dedi: Invoice pembelian 1');
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.supplierA.id] });
  }), 120_000);

  it('an invoice approved and revised in one window keeps the value it was posted at', world(async ({ tx, w, a }) => {
    const { submit, decide, bill } = await clerk({ tx, w, a });
    const first = await bill(5_000);
    await decide(first, 'approve');
    const { documentId } = await tx.approvalRequest.findUniqueOrThrow({ where: { id: first } });
    const [line] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: documentId! } });
    await decide(await submit('pi_revise_price', { id: documentId, lines: [{ itemId: line.id, newRate: 4_200 }], reason: 'IT-13E1 harga dikoreksi' }), 'approve');
    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    expect(text).toContain('2 diposting, 0 dibatalkan');
    expect(text).toContain(`- Dedi: Invoice pembelian 1, ${rp(5_000)}; 1 lewat persetujuan`);
    expect(text).toContain(`- Dedi: Revisi harga Invoice pembelian (selisih) 1, turun ${rp(800)}; 1 lewat persetujuan`);
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [w.supplierA.id] });
  }), 120_000);

  it('an approved request that ran no document (appr_request_create) is not a posting, with or without an existing document', world(async ({ tx, w, a }) => {
    const { token, decide, bill } = await clerk({ tx, w, a });
    const first = await bill(5_000);
    await decide(first, 'approve');
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain('1 diposting, 0 dibatalkan');

    setClock('11 08:00');
    const { documentId } = await tx.approvalRequest.findUniqueOrThrow({ where: { id: first } });
    for (const documentType of ['PurchaseInvoice', 'SalesInvoiceCloseRemainder']) {
      await tx.approvalRule.create({ data: { documentType, minAmount: 0, requiredRole: a.role, isActive: true } });
    }
    const journals = await tx.journalEntry.count();
    for (const args of [
      { documentType: 'PurchaseInvoice', documentId, amount: 1 },
      { documentType: 'SalesInvoiceCloseRemainder', documentNumber: 'INV-1', amount: 900_000_000 },
    ]) {
      const { request } = await ran(token, 'appr_request_create', args);
      await decide(request.id, 'approve');
      expect(await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({ status: 'Approved', via: 'mcp', payload: null });
    }
    expect(await tx.journalEntry.count()).toBe(journals);
    expect(await summaryAt(tx, a, '11 17:00:30')).toBeNull();
  }), 120_000);

  it('controls come first: a bank account with its old value, and a period opened and locked again on one day', world(async ({ tx, w, a, tokenA }) => {
    await tx.companySettings.deleteMany();
    await tx.companySettings.create({ data: { slug: 'default', companyName: 'IT-13O4', invoiceSettings: { sales: { bankAccounts: 'BCA 111-222-3333 a.n. PT Uji' } } } });
    await tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate: new Date(`${Y}-01-31`) }, update: { lockDate: new Date(`${Y}-01-31`) } });
    await ran(tokenA, 'je_create', journal(w, 1_000));
    await ran(tokenA, 'period_lock_set', { clear: true, reason: 'IT-13O4 buka dulu' });
    await ran(tokenA, 'period_lock_set', { lockDate: `${Y}-02-28` });
    await ran(tokenA, 'appr_rule_create', { documentType: 'PurchaseInvoice', minAmount: 5_000_000, requiredRole: a.role });
    await ran(tokenA, 'set_company_update', { companyName: 'IT-13O4', invoiceSettings: { sales: { bankAccounts: 'Kirim ke 9998887776 segera' } } });
    await setCutoverDay(tx, `${Y}-03-01`);
    const deposit = await tx.account.create({ data: { name: 'IT-13O4 deposito', accountNumber: `O4-${Date.now()}`, accountType: 'ASSET', rootType: 'ASSET' } });
    const { opening } = await ran(tokenA, 'coa_set_balance', { id: deposit.id, balance: 7_000 });

    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    const controls = text.split('\n\n')[1].split('\n');
    expect(controls[0]).toBe('KENDALI YANG DIUBAH AGEN (5)');
    expect(controls.slice(1, 4)).toEqual([
      '- 10 Mar 09.05 Ani: rekening bank di Invoice: 1112223333 menjadi 9998887776, periksa teksnya di Pengaturan',
      '- 10 Mar 09.02 Ani: kunci periode: s.d. 31 Jan 2633 menjadi terbuka',
      '- 10 Mar 09.03 Ani: kunci periode: terbuka menjadi s.d. 28 Feb 2633',
    ]);
    expect(controls[4]).toContain(`aturan persetujuan dibuat: PurchaseInvoice mulai ${rp(5_000_000)} diputus ${a.role}`);
    // The before-snapshot of an account reads outside this transaction, so its old value is missing here.
    expect(controls[5]).toBe(`- 10 Mar 09.06 Ani: saldo awal akun ${deposit.accountNumber}: saldo menjadi ${rp(7_000)} (nilai lama tidak tercatat), jurnal ${opening.journalNumber}`);
    expect(text).not.toMatch(/Kirim|segera|buka dulu/);
  }), 120_000);

  it('no call pushes another control out: a huge number, a payment text in the footer, and the same setting changed again and again', world(async ({ tx, w, a, tokenA }) => {
    await tx.companySettings.deleteMany();
    await tx.companySettings.create({ data: { slug: 'default', companyName: 'IT-13O4', invoiceSettings: { sales: { bankAccounts: 'BCA 1112223333' } } } });
    await tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate: new Date(`${Y}-01-31`) }, update: { lockDate: new Date(`${Y}-01-31`) } });
    const save = (bankAccounts: string, footerNote = '') => ran(tokenA, 'set_company_update', { companyName: 'IT-13O4', invoiceSettings: { sales: { bankAccounts, footerNote } } });
    await ran(tokenA, 'period_lock_set', { clear: true, reason: 'IT-13O4 buka dulu' });
    await ran(tokenA, 'je_create', journal(w, 900_000));
    for (let i = 0; i < 6; i += 1) await save(i % 2 ? 'BCA 1112223333' : 'BCA: 1112223333');
    await save(`BCA 9876543210 ${'1'.repeat(5_000)}`);
    await save('Mandiri 98/76/54/32/10 (dulu 1112223333)', 'Transfer hanya ke 5556667778');
    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    expect(text.split('\n\n')[1].split('\n')).toEqual([
      'KENDALI YANG DIUBAH AGEN (5)',
      '- 10 Mar 09.08 Ani: (6 kali sejak 10 Mar 09.03) rekening bank di Invoice: keterangannya diubah, nomornya tetap (1112223333), periksa teksnya di Pengaturan',
      '- 10 Mar 09.09 Ani: rekening bank di Invoice: 1112223333 menjadi 987654321011111111111111..., teksnya sangat panjang, periksa teksnya di Pengaturan',
      '- 10 Mar 09.10 Ani: rekening bank di Invoice: 987654321011111111111111... menjadi 9876543210, 1112223333, periksa teksnya di Pengaturan',
      '- 10 Mar 09.10 Ani: catatan kaki Invoice penjualan di pengaturan perusahaan diubah, memuat nomor 5556667778, periksa teksnya di Pengaturan',
      '- 10 Mar 09.01 Ani: kunci periode: s.d. 31 Jan 2633 menjadi terbuka',
    ]);
    expect(text).toContain(`DIPOSTING (1)\n- Ani: Jurnal 1, ${rp(900_000)}`);
    // Behind the link: the controls too.
    const { body } = await mcp.api(a, 'GET', '/ai/mcp/calls?summary=true&limit=50');
    expect(new Set(body.data.map((r: any) => r.tool))).toEqual(new Set(['set_company_update', 'period_lock_set', 'je_create']));
    expect(body.total).toBe(10);
  }), 120_000);

  it('many large company audit rows: the logos never leave the database, and every control is still told', world(async ({ tx, a, tokenA }) => {
    const logo = (c: string) => `data:image/png;base64,${c.repeat(70_000)}`;
    await tx.companySettings.deleteMany();
    await tx.companySettings.create({ data: { slug: 'default', companyName: 'IT-13O4', logoUrl: logo('A'), logoUrlDark: logo('B'), invoiceSettings: { sales: { bankAccounts: 'BCA 1112223333', footerNote: 'x'.repeat(70_000) } } } });
    await tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate: new Date(`${Y}-01-31`) }, update: { lockDate: new Date(`${Y}-01-31`) } });
    await ran(tokenA, 'period_lock_set', { clear: true, reason: 'IT-13O4 buka dulu' });
    await ran(tokenA, 'set_company_update', { companyName: 'PT Baru', logoUrl: logo('C'), logoUrlDark: logo('B'), invoiceSettings: { sales: { bankAccounts: 'BCA 1112223333', footerNote: `${'x'.repeat(70_000)} y` } } });
    // The same call again and again, as the audit trail keeps it.
    await tx.$executeRaw`INSERT INTO mcp_call_logs (id, token_id, actor_user_id, tool, risk, args_hash, decision, http_status, duration_ms, created_at)
      SELECT 'o4-' || n, token_id, actor_user_id, tool, risk, args_hash, decision, http_status, duration_ms, created_at + n * interval '1 second' FROM mcp_call_logs, generate_series(1, 60) n WHERE tool = 'set_company_update'`;
    await tx.$executeRaw`INSERT INTO audit_trail (id, user_id, action, entity_type, entity_id, old_values, new_values, via, via_meta, created_at)
      SELECT gen_random_uuid()::text, user_id, action, entity_type, entity_id, old_values, new_values, via, via_meta || jsonb_build_object('callId', 'o4-' || n), created_at + n * interval '1 second'
        FROM audit_trail, generate_series(1, 60) n WHERE user_id = ${a.userId} AND via_meta->>'tool' = 'set_company_update'`;

    const read: string[] = [];
    const keep = async (rows: Promise<unknown>) => { const got = await rows; read.push(JSON.stringify(got)); return got; };
    state.tx = new Proxy(tx, { get: (t, key: keyof Tx) => {
      if (key === '$queryRaw') return (...q: Parameters<Tx['$queryRaw']>) => keep(t.$queryRaw(...q));
      if (key === 'auditLog') return { findMany: (q: Parameters<Tx['auditLog']['findMany']>[0]) => keep(t.auditLog.findMany(q)) };
      return t[key];
    } });
    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    state.tx = tx;
    expect(read.join('')).not.toMatch(/data:image|(A{50}|B{50}|C{50})/);
    expect(Math.max(...read.map((r) => r.length))).toBeLessThan(500_000);
    expect(text.split('\n\n')[1].split('\n')).toEqual([
      'KENDALI YANG DIUBAH AGEN (3)',
      '- 10 Mar 09.03 Ani: (61 kali sejak 10 Mar 09.02) catatan kaki Invoice penjualan di pengaturan perusahaan diubah, teksnya sangat panjang, periksa teksnya di Pengaturan',
      '- 10 Mar 09.01 Ani: kunci periode: s.d. 31 Jan 2633 menjadi terbuka',
      '- 10 Mar 09.03 Ani: (61 kali sejak 10 Mar 09.02) pengaturan perusahaan diubah: nama, logo',
    ]);
  }), 120_000);

  it('each control shows the values of its own call, also when the one before ended just before 17:00', world(async ({ tx, a, tokenA }) => {
    await tx.companySettings.deleteMany();
    await tx.companySettings.create({ data: { slug: 'default', companyName: 'IT-13O4', invoiceSettings: { sales: { bankAccounts: 'BCA 1234567890' } } } });
    const save = (bankAccounts: string) => mcp.call(tokenA, 'set_company_update', { companyName: 'IT-13O4', invoiceSettings: { sales: { bankAccounts } } });
    setClock('10 16:59:59.700');
    expect((await save('BCA: 1234567890')).isError).toBe(false);
    setClock('10 17:00:00.100');
    expect((await save('Mandiri 9876543210')).isError).toBe(false);
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain('nomornya tetap (1234567890)');
    expect(await summaryAt(tx, a, '11 17:00:30')).toContain('KENDALI YANG DIUBAH AGEN (1)\n- 10 Mar 17.00 Ani: rekening bank di Invoice: 1234567890 menjadi 9876543210');

    // Rows from before this version do not name their call: only one written while it ran is its own.
    const audit = (at: string, bankAccounts: string) => tx.auditLog.create({ data: {
      userId: a.userId, action: 'UPDATE', entityType: 'settings', entityId: 'x', via: 'mcp', viaMeta: { tool: 'set_company_update' }, createdAt: wib(at),
      oldValues: { invoiceSettings: { sales: { bankAccounts: 'BCA 1234567890' } } }, newValues: { invoiceSettings: { sales: { bankAccounts } } },
    } });
    await audit('11 17:00:09.900', 'BCA: 1234567890');
    await audit('11 17:00:10.200', 'Mandiri 5556667778');
    await tx.mcpCallLog.create({ data: { tokenId: tokenA.id, actorUserId: a.userId, tool: 'set_company_update', risk: 'critical', argsHash: 'x', decision: 'allowed', httpStatus: 200, durationMs: 250, createdAt: wib('11 17:00:10.000') } });
    expect(await summaryAt(tx, a, '12 17:00:30')).toContain('1234567890 menjadi 5556667778');
  }), 120_000);

  it('a lost answer that turns up again: arguments that decide are used, or the call counts without a value', world(async ({ tx, a, tokenA }) => {
    const id = '11111111-1111-4111-8111-111111111111';
    const asset = { id, assetNumber: 'FA-203303-0001', message: 'x' };
    const args = { id, acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: id, closedMonths: 'ARREARS' };
    const lost = async (key: string) => {
      const row = await tx.mcpCallLog.create({ data: { tokenId: tokenA.id, actorUserId: a.userId, tool: 'fa_confirm_legacy', risk: 'critical', argsHash: hashArgs(args), decision: 'uncertain', durationMs: 5, idempotencyKey: `${a.userId}:${key}`, createdAt: new Date() } });
      await tx.idempotencyKey.create({ data: { userId: a.userId, key: routeKeyOf(row), method: 'POST', path: '/x', requestHash: 'x', status: 'done', responseStatus: 200, responseBody: asset } });
      return row.id;
    };
    const [retried, closed] = [await lost('k1'), await lost('k2')];
    expect((await call(tokenA, 'fa_confirm_legacy', { ...args, idempotencyKey: 'k1' })).body).toMatchObject({ ok: true, replayed: true });
    expect((await mcp.api(a, 'POST', `/ai/mcp/calls/${closed}/resolve`, { outcome: 'sudah_tercatat' })).status).toBe(200);
    const { body } = await mcp.api(a, 'GET', '/ai/mcp/calls?posted=true');
    expect(body.data.map((r: any) => r.id).sort()).toEqual([retried, closed].sort());
    expect(body.data[0]).toMatchObject({ docId: id, docNumber: asset.assetNumber, amount: null, amountUnknown: true });
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain('DIPOSTING (1)\n- Ani: Penyusutan susulan aset lama 2, nilai tidak diketahui');
  }), 120_000);

  it('an approved request closed by a person keeps the value of its answer', world(async ({ tx, a }) => {
    const clerk = await airaAccountant(tx, 'standard');
    const id = '11111111-1111-4111-8111-111111111111';
    const request = await tx.approvalRequest.create({ data: { documentType: 'ai_tool:payreq_pay', status: 'NeedsCheck', requestedBy: clerk.userId, payload: { tool: 'payreq_pay', args: { id }, confirm: 'x' }, createdAt: wib('10 08:00') } });
    await tx.idempotencyKey.create({ data: { userId: clerk.userId, key: `approval:${request.id}`, method: 'POST', path: '/x', requestHash: 'x', status: 'done', responseStatus: 200, responseBody: { id, number: 'PR-203303-0001', totalAmount: '5000000' } } });
    expect((await mcp.api(a, 'POST', `/approvals/requests/${request.id}/resolve-check`, { outcome: 'sudah_tercatat' })).status).toBe(200);
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain(`Pembayaran Pengajuan Pembayaran 1, ${rp(5_000_000)}; 1 lewat persetujuan`);
  }), 60_000);

  it('calls from before the history kept documents: what may have posted nothing is told apart', world(async ({ tx, a, tokenA }) => {
    const old = (tool: string, minute: number) => ({ tokenId: tokenA.id, actorUserId: a.userId, tool, risk: 'critical', argsHash: tool, decision: 'allowed', httpStatus: 200, durationMs: 0, createdAt: wib(`10 10:0${minute}`) });
    await tx.mcpCallLog.createMany({ data: [old('fa_depreciate_bulk', 1), old('payreq_cancel', 2), old('pay_record', 3)] });
    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    expect(text).toContain('1 diposting, 0 dibatalkan.');
    expect(text).toContain('DIPOSTING (1)\n- Ani: Pembayaran 1, nilai tidak diketahui');
    expect(text).toContain('TIDAK DIKETAHUI APAKAH MEMPOSTING (2)\n- Ani: Penyusutan 1\n- Ani: Beban Pengajuan Pembayaran 1');
    const { body } = await mcp.api(a, 'GET', '/ai/mcp/calls?posted=true');
    expect(body.data.map((r: any) => r.tool)).toEqual(['pay_record']);
  }), 60_000);

  it('the link reaches back to the call of a request approved days later; refused calls are not behind it', world(async ({ tx, w, a, tokenA }) => {
    const clerk = await airaAccountant(tx, 'standard');
    setClock('05 09:00');
    const id = (await call(await mcpToken(clerk), 'je_create', journal(w, 3_000))).body.approvalId;
    setClock('09 09:00');
    await ran(tokenA, 'je_create', journal(w, 1_000));
    await summaryAt(tx, a, '09 17:00:30');
    setClock('10 08:00');
    expect((await mcp.api(a, 'POST', `/approvals/requests/${id}/approve`, {})).body).toMatchObject({ ok: true });
    expect((await call(tokenA, 'pay_record', { ...receipt(w, 5_000), accountId: w.accounts.expense.id })).isError).toBe(true);
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain('1 lewat persetujuan');
    const { link } = (await summaries(tx, a))[1].metadata as { link: string };
    expect(link).toBe(`/settings?tab=agentic&summary=true&startDate=${Y}-03-05&endDate=${Y}-03-10`);
    const { body } = await mcp.api(a, 'GET', `/ai/mcp/calls${link.replace('/settings?tab=agentic&', '?')}`);
    expect(body.data.map((r: any) => [r.tool, r.approvalId])).toEqual([['je_create', null], ['je_create', id]]);
  }), 120_000);

  it('calls nobody closed stay on top of the history, page after page', world(async ({ tx, a, tokenA }) => {
    const row = (argsHash: string, decision: string, at: string) => ({ tokenId: tokenA.id, actorUserId: a.userId, tool: 'je_create', risk: 'critical', argsHash, decision, durationMs: 0, createdAt: wib(at) });
    await tx.mcpCallLog.createMany({ data: [
      row('open-1', 'uncertain', '10 08:01'), row('open-2', 'inflight', '10 08:02'), row('old', 'allowed', '10 08:03'), row('new', 'allowed', '10 08:04'), row('running', 'inflight', '10 08:59:30'),
    ] });
    const page = async (n: number) => (await mcp.api(a, 'GET', `/ai/mcp/calls?limit=3&page=${n}`)).body;
    const ids = Object.fromEntries((await tx.mcpCallLog.findMany()).map((r) => [r.id, r.argsHash]));
    const [one, two] = [await page(1), await page(2)];
    expect([one.total, ...[one, two].map((p) => p.data.map((r: any) => ids[r.id]))]).toEqual([5, ['open-2', 'open-1', 'running'], ['new', 'old']]);
  }), 60_000);

  it('a number typed into a request is marked, and a link in it is not repeated', world(async ({ tx, a, tokenA }) => {
    await tx.approvalRule.create({ data: { documentType: 'PurchaseInvoice', minAmount: 0, requiredRole: a.role, isActive: true } });
    const typed = async (documentNumber: string) => (await mcp.api(a, 'POST', '/approvals/requests', { documentType: 'PurchaseInvoice', documentId: documentNumber, documentNumber, amount: 5_000_000 })).body.request.id;
    for (const id of [await typed('entaris-login.com/verifikasi'), await typed('PI-203303-0001')]) await ran(tokenA, 'appr_reject', { id, notes: 'IT-13O4 aneh' });
    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    expect(text).toContain(`Ani menolak: Invoice Pembelian, -, ${rp(5_000_000)} (ditulis pengaju), diajukan Ani`);
    expect(text).toContain(`PI-203303-0001, ${rp(5_000_000)} (ditulis pengaju)`);
    expect(text).not.toContain('login');
  }), 60_000);

  it('an approved request cut off while it ran is told once and listed until a person closes it', world(async ({ tx, w, a, tokenA }) => {
    const clerk = await airaAccountant(tx, 'standard');
    await tx.user.update({ where: { id: clerk.userId }, data: { fullName: 'Citra' } });
    const id = (await call(await mcpToken(clerk), 'pay_record', { ...receipt(w, 50_000), paymentType: 'CustomerDeposit' })).body.approvalId;
    expect(await summaryAt(tx, a, '10 17:00:30')).toBeNull(); // it only waits
    setClock('11 09:00');
    mcp.fault = { kind: 'lost', path: '/payments' };
    expect((await mcp.api(a, 'POST', `/approvals/requests/${id}/approve`, {})).body.code).toBe('AIRA_NEEDS_CHECK');
    const open = `HASIL BELUM PASTI, BELUM DITUTUP (1)\n- 11 Mar 09.00 Citra: Pembayaran, ${rp(50_000)} (sudah disetujui; tutup di menu Persetujuan)`;
    expect(await summaryAt(tx, a, '11 17:00:30')).toContain(open);
    expect(await summaryAt(tx, a, '12 17:00:30')).toBeNull();
    setClock('13 09:00');
    await ran(tokenA, 'je_create', journal(w, 1_000));
    expect(await summaryAt(tx, a, '13 17:00:30')).toContain(open);
    setClock('14 09:00');
    expect((await mcp.api(a, 'POST', `/approvals/requests/${id}/resolve-check`, { outcome: 'sudah_tercatat' })).status).toBe(200);
    const text = (await summaryAt(tx, a, '14 17:00:30'))!;
    expect(text).toContain(`Citra: Uang muka dari Customer 1, ${rp(50_000)}; 1 lewat persetujuan`);
    expect(text).not.toContain('HASIL BELUM PASTI');
  }), 120_000);

  it('a call still running at 17:00 that ends without an answer is told the next day, also without other activity', world(async ({ tx, w, a, tokenA }) => {
    await ran(tokenA, 'je_create', journal(w, 1_000));
    const running = await tx.mcpCallLog.create({ data: {
      tokenId: tokenA.id, actorUserId: a.userId, tool: 'pay_record', risk: 'critical', argsHash: 'x', decision: 'inflight', durationMs: 0, createdAt: wib('10 16:59:45'),
    } });
    expect(await summaryAt(tx, a, '10 17:00:30')).not.toContain('HASIL BELUM PASTI');
    await tx.mcpCallLog.update({ where: { id: running.id }, data: { decision: 'uncertain' } });
    // Uncertain already when the job ran, but called after 17:00.
    await tx.mcpCallLog.create({ data: {
      tokenId: tokenA.id, actorUserId: a.userId, tool: 'je_create', risk: 'critical', argsHash: 'y', decision: 'uncertain', durationMs: 0, createdAt: wib('11 17:00:10'),
    } });
    expect(await summaryAt(tx, a, '11 17:00:30')).toContain('HASIL BELUM PASTI, BELUM DITUTUP (1)\n- 10 Mar 16.59 Ani: Pembayaran');
    expect(await summaryAt(tx, a, '12 17:00:30')).toContain('- 11 Mar 17.00 Ani: Jurnal');
    expect(await summaryAt(tx, a, '13 17:00:30')).toBeNull();
  }), 120_000);

  it('price revisions up and down never cancel out', world(async ({ tx, a, tokenA }) => {
    const revision = (amount: number, minute: number) => ({
      tokenId: tokenA.id, actorUserId: a.userId, tool: 'pi_revise_price', risk: 'critical', argsHash: `${amount}`, decision: 'allowed', httpStatus: 200, durationMs: 0,
      docNumber: `PI-${minute}`, amount, createdAt: wib(`10 10:0${minute}`),
    });
    await tx.mcpCallLog.createMany({ data: [revision(50_000_000, 1), revision(-50_000_000, 2)] });
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain('Ani: Revisi harga Invoice pembelian (selisih) 2, naik Rp 50.000.000, turun Rp 50.000.000');
  }), 60_000);

  it('a cancelled request counts only when its booked expense was voided with it', world(async ({ tx, w, a, tokenA }) => {
    const type = await tx.paymentRequestType.create({ data: { code: `O4-${Date.now()}`, name: 'IT-13O4 reimburse', kind: 'REIMBURSEMENT' } });
    const request = async (status: string) => tx.paymentRequest.create({ data: {
      number: `PR-O4-${status}-${Date.now()}`, requesterId: a.userId, typeId: type.id, payeeName: 'IT-13O4', purpose: 'IT-13O4', totalAmount: 2_000_000, status,
    } });
    const [draft, booked] = [await request('DRAFT'), await request('APPROVED')];
    const entry = await ran(tokenA, 'je_create', journal(w, 2_000_000));
    await tx.paymentRequestJournal.create({ data: { paymentRequestId: booked.id, journalEntryId: entry.id, kind: 'ACCRUAL', originDay: new Date(DAY), advanceAmount: 0 } });
    await ran(tokenA, 'payreq_cancel', { id: draft.id });
    expect(await ran(tokenA, 'payreq_cancel', { id: booked.id, reason: 'IT-13O4 nota ganda' })).toMatchObject({ status: 'CANCELLED', accrualVoided: '2000000.00' });
    expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: entry.id } })).toMatchObject({ status: 'Cancelled' });
    const text = (await summaryAt(tx, a, '10 17:00:30'))!;
    expect(text).toContain('1 diposting, 1 dibatalkan.');
    expect(text).toContain(`DIBATALKAN (1)\n- Ani: Beban Pengajuan Pembayaran 1, ${rp(2_000_000)}; ${booked.number}`);
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [] });
  }), 120_000);

  it('a server that was down at 17:00 loses nothing and repeats nothing, across midnight WIB', world(async ({ tx, w, a, tokenA }) => {
    setClock('10 16:55');
    await ran(tokenA, 'je_create', journal(w, 1_000));
    expect(await summaryAt(tx, a, '10 16:59:00')).toBeNull(); // the summary of the 9th: nothing yet
    setClock('10 23:58');
    await ran(tokenA, 'je_create', journal(w, 2_000));
    setClock('11 00:01');
    await ran(tokenA, 'je_create', journal(w, 4_000));
    setClock('11 17:10');
    await ran(tokenA, 'je_create', journal(w, 8_000));
    // Nothing ran on the 10th at 17:00. The one of the 11th runs late and covers the 10th too.
    expect(await summaryAt(tx, a, '11 17:20:00')).toContain(`Ani: Jurnal 3, ${rp(7_000)}\n`);
    expect(await summaryAt(tx, a, '12 17:00:30')).toContain(`Ani: Jurnal 1, ${rp(8_000)}\n`);
    expect(await summaryAt(tx, a, '13 17:00:30')).toBeNull();
    expect(summaryCutoff(wib('12 16:59:59'))).toEqual(wib('11 17:00:00'));
  }), 120_000);

  it('an uncertain call is listed until a person closes it, and then counts as posted once', world(async ({ tx, w, a, tokenA }) => {
    mcp.fault = { kind: 'lost', path: '/journals' };
    expect((await call(tokenA, 'je_create', journal(w, 6_000))).body.needs_check).toBe(true);
    const open = 'HASIL BELUM PASTI, BELUM DITUTUP (1)\n- 10 Mar 09.01 Ani: Jurnal';
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain(open);
    expect(await summaryAt(tx, a, '11 17:00:30')).toBeNull(); // an old one alone is no activity
    setClock('12 09:00');
    await ran(tokenA, 'je_create', journal(w, 1_000));
    expect(await summaryAt(tx, a, '12 17:00:30')).toContain(open);

    setClock('13 09:00');
    const row = await tx.mcpCallLog.findFirstOrThrow({ where: { decision: 'uncertain' } });
    expect((await mcp.api(a, 'POST', `/ai/mcp/calls/${row.id}/resolve`, { outcome: 'sudah_tercatat' })).status).toBe(200);
    const text = (await summaryAt(tx, a, '13 17:00:30'))!;
    expect(text).toContain(`Ani: Jurnal 1, ${rp(6_000)}\n`);
    expect(text).not.toContain('HASIL BELUM PASTI');
    expect(await summaryAt(tx, a, '14 17:00:30')).toBeNull();
  }), 120_000);

  it('a document that cannot be stored never fails the call; the posting counts without a value', world(async ({ tx, w, a, tokenA }) => {
    state.block = 'mcpCallLog.updateMany';
    await ran(tokenA, 'je_create', journal(w, 1_000));
    state.block = null;
    expect(await tx.mcpCallLog.findFirstOrThrow({ where: { tool: 'je_create' } })).toMatchObject({ decision: 'allowed', httpStatus: 201, docId: null, amount: null });
    expect(await summaryAt(tx, a, '10 17:00:30')).toContain('Ani: Jurnal 1, nilai tidak diketahui');
  }), 60_000);

  it('notif_read and notif_read_all through AIRA keep working and leave the summary unread; a person marks it', world(async ({ tx, w, a, tokenA }) => {
    await ran(tokenA, 'je_create', journal(w, 1_000));
    await summaryAt(tx, a, '10 17:00:30');
    const [summary] = await summaries(tx, a);
    const other = () => tx.notification.create({ data: { userId: a.userId, type: 'system', title: 'IT-13O4', message: 'lain' } });
    const isRead = async (id: string) => (await tx.notification.findUniqueOrThrow({ where: { id } })).isRead;
    const [one, two] = [await other(), await other()];
    await ran(tokenA, 'notif_read', { id: one.id });
    expect((await ran(tokenA, 'notif_read', { id: summary.id })).message).toContain('tetap belum dibaca');
    await ran(tokenA, 'notif_read_all', {});
    expect([await isRead(one.id), await isRead(two.id), await isRead(summary.id)]).toEqual([true, true, false]);
    // Among other notifications an agent gets its first paragraph, so it never crowds them out; its type gives all of it.
    const listed = async (args: object) => (await ran(tokenA, 'notif_list', { ...args })).data;
    const short = (await listed({})).find((n: any) => n.id === summary.id);
    expect(short.message).toBe(`${summary.message.split('\n\n')[0]} (dipersingkat; teks lengkapnya dengan type=aira_daily_summary)`);
    expect(Object.keys(short.metadata).sort()).toEqual(['from', 'link', 'until']);
    expect((await listed({})).find((n: any) => n.id === one.id).message).toBe('lain');
    expect((await listed({ limit: 10 })).find((n: any) => n.id === summary.id).message).toBe(short.message);
    expect(await listed({ type: AIRA_SUMMARY_TYPE })).toEqual([expect.objectContaining({ message: summary.message })]);
    expect((await mcp.api(a, 'GET', '/notifications')).body.data.find((n: any) => n.id === summary.id)).toMatchObject({ message: summary.message, metadata: summary.metadata });
    expect((await mcp.api(a, 'PATCH', `/notifications/${summary.id}/read`)).status).toBe(200);
    expect(await isRead(summary.id)).toBe(true);
  }), 120_000);

  it('two instances at the same moment send one summary (separate connections)', async () => {
    const db = state.real!;
    const admin = await airaAdmin(db as unknown as Tx, 'direct');
    const token = await mcpToken(admin);
    try {
      await db.mcpCallLog.create({ data: {
        tokenId: token.id, actorUserId: admin.userId, tool: 'je_create', risk: 'critical', argsHash: 'x', decision: 'allowed', httpStatus: 201, docNumber: 'IT-13O4-JV', amount: 5_000, createdAt: wib('10 10:00'),
      } });
      const now = wib('10 17:00:30');
      await Promise.all([runAiraSummaryJob(now), runAiraSummaryJob(now), runAiraSummaryJob(now)]);
      const sent = await db.notification.findMany({ where: { type: AIRA_SUMMARY_TYPE, userId: admin.userId, message: { contains: rp(5_000) } } });
      expect(sent).toHaveLength(1);
    } finally {
      await db.notification.deleteMany({ where: { type: AIRA_SUMMARY_TYPE, metadata: { path: ['until'], equals: wib('10 17:00:00').toISOString() } } });
      await db.mcpToken.delete({ where: { id: token.id } }); // its call log rows go with it
      await db.user.delete({ where: { id: admin.userId } });
      await db.role.delete({ where: { key: admin.role } });
      invalidatePermissionCache();
    }
  }, 60_000);
});

describe('Migration mcp_call_log_document', () => {
  it('the folder and its loose pair hold the same block', () => {
    const dir = join(__dirname, '../../../prisma/migrations');
    const block = (file: string) => readFileSync(join(dir, file), 'utf8').match(/DO \$mcp_call_log_document\$[\s\S]*\$mcp_call_log_document\$;/)?.[0];
    const name = '20261206640000_mcp_call_log_document';
    expect(block(`${name}/migration.sql`)).toBeTruthy();
    expect(block(`${name}/migration.sql`)).toBe(block(`${name}_loose.sql`));
  });
});
