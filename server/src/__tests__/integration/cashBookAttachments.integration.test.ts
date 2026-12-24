/**
 * Attachments reach the document they are about (plan step 13, PR-13.F2, fixture year 2613), over HTTP to
 * /mcp and /api: a photo on a cash book row moves to the journal of the row, stays with a discarded draft
 * and follows the rights of the journal; a file on a request moves to what its approval made. The last
 * block uses committed rows and separate connections.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
const dir = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/it-13f2-${process.pid}`;
  process.env.UPLOAD_DIR = path;
  delete process.env.PUBLIC_BASE_URL;
  return path;
});
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { getTool } from '../../ai/registry';
import { queueToolCall } from '../../mcp/queue';
import { createCashBookDraft, discardCashBookDraft } from '../../services/cashBookDraft';
import { postCashBookDraft } from '../../services/cashBookDraftPost';
import { createPaymentRequestInTx } from '../../services/paymentRequestService';
import { PO_APPROVAL_PENDING } from '../../services/purchaseOrderLifecycle';
import { submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { systemAccounts } from '../../services/systemAccounts';
import { addTransactionAttachments } from '../../services/transactionAttachments';
import { generateToken } from '../../utils/auth';
import { voidJournalInTx } from '../../utils/journalCancel';
import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, purchaseInvoice, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2613;
const day = (md: string) => `${Y}-${md}`;
const mcp = new McpHarness();
let photo: Buffer;

beforeAll(async () => {
  if (hasDb) await mcp.start();
  photo = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#c08040' } }).jpeg().toBuffer();
});
afterEach(() => { mcp.fault = null; });
afterAll(async () => {
  if (hasDb) await mcp.stop();
  rmSync(dir, { recursive: true, force: true });
});

const files = (): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name).sort() : []);

interface World { tx: Tx; w: PaymentFlowWorld }
const withWorld = (fn: (c: World) => Promise<void>) => () => inRollback(state, async (tx) => {
  await setCutoverDay(tx, day('01-01'));
  await fn({ tx, w: await createPaymentFlowWorld(tx, Y) });
});
const reports = (tx: Tx, agingParties: string[] = []) => assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01'), agingParties });

const spent = (w: PaymentFlowWorld, description: string, keluar: number) => ({ description, keluar, txnType: 'pengeluaran', accountId: w.accounts.expense.id, confidence: 0.95 });

async function ok(token: McpToken, tool: string, args: Record<string, unknown>) {
  const answer = await mcp.call(token, tool, args);
  expect(answer.body, `${tool}: ${answer.text}`).toMatchObject({ ok: true });
  return answer.body.data;
}
/** A draft of the agent; returns its id and the ids of its rows. */
async function newDraft(token: McpToken, w: PaymentFlowWorld, rows: object[]): Promise<{ id: string; rows: string[] }> {
  const draft = await ok(token, 'kas_buat_draft_dari_baris', { entryDate: day('03-10'), cashAccountId: w.accounts.cash.id, rows });
  return { id: draft.id, rows: draft.rows.map((r: { id: string }) => r.id) };
}
const inline = (referenceType: string, referenceId: string, fileName = 'nota.jpg') => ({ referenceType, referenceId, fileName, contentBase64: photo.toString('base64') });
const attach = async (token: McpToken, type: string, id: string, fileName?: string) => (await ok(token, 'att_upload', inline(type, id, fileName)))[0] as { id: string };
async function uploadLink(token: McpToken, referenceType: string, referenceId: string): Promise<string> {
  return (await ok(token, 'att_upload_link', { referenceType, referenceId, fileName: 'nota.jpg', mimeType: 'image/jpeg' })).url;
}
async function put(url: string): Promise<{ status: number; body: any }> {
  const res = await fetch(mcp.base + url, { method: 'PUT', body: new Uint8Array(photo) });
  return { status: res.status, body: await res.json() };
}
/** Where an attachment is now, as `type id`. */
async function placeOf(tx: Tx, id: string): Promise<string> {
  const a = await tx.transactionAttachment.findUniqueOrThrow({ where: { id } });
  return `${a.referenceType} ${a.referenceId}`;
}

d('a photo on a cash book row', () => {
  it('level Langsung: photo, draft, posting; the photo opens from the journal of its row', withWorld(async ({ tx, w }) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const draft = await newDraft(token, w, [spent(w, 'Bensin', 75_000), spent(w, 'Parkir', 5_000), { ...spent(w, 'Tol', 10_000) }]);
    const [bensin, parkir, tol] = draft.rows;
    const sent = await put(await uploadLink(token, 'cash_book_draft_row', bensin));
    expect(sent, JSON.stringify(sent.body)).toMatchObject({ status: 201, body: { referenceType: 'cash_book_draft_row', referenceId: bensin } });
    const second = await attach(token, 'cash_book_draft_row', bensin, 'struk.jpg');
    const onTol = await attach(token, 'cash_book_draft_row', tol);
    await ok(token, 'kas_draft_ubah_baris', { id: draft.id, rows: [{ id: tol, skip: true }] });

    // Seen while reviewing, on the screen and by the agent.
    const listed = [{ id: sent.body.id, rowId: bensin, fileName: 'nota.jpg' }, { id: second.id, rowId: bensin, fileName: 'struk.jpg' }, { id: onTol.id, rowId: tol }];
    expect((await mcp.api(admin, 'GET', `/cash-book-drafts/${draft.id}`)).body.attachments).toMatchObject(listed);
    expect((await ok(token, 'kas_draft_get', { id: draft.id })).attachments).toMatchObject(listed);

    const early = await uploadLink(token, 'cash_book_draft_row', parkir);
    const posted = await ok(token, 'kas_draft_posting', { id: draft.id });
    expect(posted).toMatchObject({ status: 'Posted', postedCount: 2 });
    const [forBensin, forParkir] = posted.journals.map((j: { journalEntryId: string }) => j.journalEntryId);

    const onJournal = await mcp.api(admin, 'GET', `/attachments/journal/${forBensin}`);
    expect(onJournal.body.map((a: { id: string }) => a.id).sort()).toEqual([sent.body.id, second.id].sort());
    expect((await mcp.api(admin, 'GET', `/attachments/journal/${forParkir}`)).body).toEqual([]);
    expect(await placeOf(tx, onTol.id)).toBe(`cash_book_draft_row ${tol}`);
    const down = await fetch(mcp.base + (await ok(token, 'att_download_link', { attachmentId: sent.body.id })).url);
    expect([down.status, down.headers.get('content-type')]).toEqual([200, 'image/webp']);
    expect((await mcp.api(admin, 'GET', `/cash-book-drafts/${draft.id}`)).body.attachments).toMatchObject(listed);

    // A posted row takes no more files, also not on a link from before.
    const before = files();
    expect((await mcp.call(token, 'att_upload', inline('cash_book_draft_row', bensin))).body).toMatchObject({ ok: false, status: 400, error: 'Baris ini sudah diposting; lampirkan ke jurnalnya.' });
    expect(await put(early)).toMatchObject({ status: 400, body: { error: 'Baris ini sudah diposting; lampirkan ke jurnalnya.' } });
    expect(files()).toEqual(before);
    expect(await tx.approvalRequest.count({ where: { requestedBy: admin.userId } })).toBe(0);
    await reports(tx);
  }), 170_000);

  it('a partial posting moves the files of the posted rows only', withWorld(async ({ tx, w }) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const draft = await newDraft(token, w, [spent(w, 'Bensin', 75_000), { ...spent(w, 'Tahun lain', 5_000), date: `${Y + 300}-01-05` }]);
    const [good, bad] = [await attach(token, 'cash_book_draft_row', draft.rows[0]), await attach(token, 'cash_book_draft_row', draft.rows[1])];
    const posted = await ok(token, 'kas_draft_posting', { id: draft.id, partial: true });
    expect(posted).toMatchObject({ status: 'PartiallyPosted', postedCount: 1 });
    expect(await placeOf(tx, good.id)).toBe(`journal ${posted.journals[0].journalEntryId}`);
    expect(await placeOf(tx, bad.id)).toBe(`cash_book_draft_row ${draft.rows[1]}`);
    await attach(token, 'cash_book_draft_row', draft.rows[1]);
    await reports(tx);
  }), 120_000);

  it('a discarded draft keeps its files, readable and closed to new ones', withWorld(async ({ tx, w }) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const gone = await newDraft(token, w, [spent(w, 'Solar', 80_000)]);
    const file = await attach(token, 'cash_book_draft_row', gone.rows[0]);
    const early = await uploadLink(token, 'cash_book_draft_row', gone.rows[0]);
    const before = files();

    await ok(token, 'kas_draft_buang', { id: gone.id });
    expect(files()).toEqual(before);
    expect(await placeOf(tx, file.id)).toBe(`cash_book_draft_row ${gone.rows[0]}`);
    expect((await mcp.api(admin, 'GET', `/cash-book-drafts/${gone.id}`)).body).toMatchObject({ status: 'Discarded', attachments: [{ id: file.id, rowId: gone.rows[0], fileName: 'nota.jpg' }] });
    const down = await fetch(mcp.base + (await ok(token, 'att_download_link', { attachmentId: file.id })).url);
    expect(down.status).toBe(200);

    expect((await mcp.call(token, 'att_upload', inline('cash_book_draft_row', gone.rows[0]))).body).toMatchObject({ ok: false, status: 400 });
    expect((await put(early)).status).toBe(400);
    expect(files()).toEqual(before);
  }), 120_000);

  it('follows the rights of the drafts, then those of the journal', withWorld(async ({ tx, w }) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const draft = await newDraft(token, w, [spent(w, 'Bensin', 75_000)]);
    const file = await attach(token, 'cash_book_draft_row', draft.rows[0]);
    const [reader, cashier, outsider] = [
      await createCapUser(tx, [], { perms: { journal: 'view' } }), await createCapUser(tx, [], { perms: { payment: 'view' } }), await createCapUser(tx, [], { perms: { sales_order: 'edit' } }),
    ];
    const opens = async (person: Person) => (await fetch(`${mcp.base}/api/attachments/file/${file.id}`, { headers: { authorization: `Bearer ${generateToken(person)}` } })).status;
    expect([await opens(reader), await opens(cashier), await opens(outsider)]).toEqual([200, 403, 403]);
    // Attaching and removing need edit.
    const body = inline('cash_book_draft_row', draft.rows[0]);
    expect((await mcp.api(reader, 'POST', '/attachments/json', body)).status).toBe(403);
    expect((await mcp.api(reader, 'DELETE', `/attachments/${file.id}`)).status).toBe(403);

    await ok(token, 'kas_draft_posting', { id: draft.id });
    // Transaksi Bank/Kas shows the journal, so a payment viewer may open it there.
    expect([await opens(reader), await opens(cashier), await opens(outsider)]).toEqual([200, 200, 403]);
    await reports(tx);
  }), 120_000);
});

d('a file on a request that waits', () => {
  const approve = (approver: Person, id: string) => mcp.api(approver, 'POST', `/approvals/requests/${id}/approve`, {});
  const queued = async (token: McpToken, tool: string, args: Record<string, unknown>): Promise<string> => {
    const answer = await mcp.call(token, tool, args);
    expect(answer.body, answer.text).toMatchObject({ status: 'pending_approval' });
    return answer.body.approvalId;
  };
  const journalArgs = (w: PaymentFlowWorld) => ({
    date: day('03-10'), narration: 'IT-13F2 bensin', items: [{ accountId: w.accounts.expense.id, debit: 75_000, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: 75_000 }],
  });

  it('level Standar: shown to the approver, then on the journal the approval made', withWorld(async ({ tx, w }) => {
    const [clerk, approver] = [await airaAccountant(tx, 'standard'), await airaAdmin(tx, 'read')];
    const token = await mcpToken(clerk);
    const id = await queued(token, 'je_create', journalArgs(w));
    const file = await attach(token, 'approval_request', id);
    expect((await mcp.api(approver, 'GET', `/approvals/requests/${id}/context`)).body.requestAttachments).toMatchObject([{ id: file.id, fileName: 'nota.jpg' }]);

    expect((await approve(approver, id)).body).toMatchObject({ ok: true, status: 'Approved' });
    const { documentId } = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
    expect(await placeOf(tx, file.id)).toBe(`journal ${documentId}`);
    expect((await mcp.api(clerk, 'GET', `/attachments/journal/${documentId}`)).body).toMatchObject([{ id: file.id }]);
    expect((await mcp.call(token, 'att_upload', inline('approval_request', id))).body).toMatchObject({ ok: false, status: 400 });
    await reports(tx);
  }), 120_000);

  it('a cash book draft: to the one journal it became; with several the file stays on the request', withWorld(async ({ tx, w }) => {
    const [clerk, approver] = [await airaAccountant(tx, 'standard'), await airaAdmin(tx, 'read')];
    const token = await mcpToken(clerk);
    const one = await newDraft(token, w, [spent(w, 'Bensin', 75_000)]);
    const onRow = await attach(token, 'cash_book_draft_row', one.rows[0]);
    const id = await queued(token, 'kas_draft_posting', { id: one.id });
    expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id } })).payload).toMatchObject({ summary: { lampiran: 1 } });
    // A photo that comes after the request does not change what was asked.
    const late = await attach(token, 'cash_book_draft_row', one.rows[0]);
    const onRequest = await attach(token, 'approval_request', id);
    expect((await approve(approver, id)).body).toMatchObject({ ok: true, status: 'Approved' });
    const { journalEntryId } = await tx.cashBookDraftRow.findUniqueOrThrow({ where: { id: one.rows[0] } });
    for (const file of [onRow, late, onRequest]) expect(await placeOf(tx, file.id)).toBe(`journal ${journalEntryId}`);

    const two = await newDraft(token, w, [spent(w, 'Solar', 80_000), spent(w, 'Parkir', 5_000)]);
    const both = await queued(token, 'kas_draft_posting', { id: two.id });
    const page = await attach(token, 'approval_request', both);
    expect((await approve(approver, both)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await placeOf(tx, page.id)).toBe(`approval_request ${both}`);
    await reports(tx);
  }), 170_000);

  it('passed on to the request for the document, and from there to the document', withWorld(async ({ tx, w }) => {
    const [clerk, approver] = [await airaAccountant(tx, 'standard'), await airaAdmin(tx, 'read')];
    const token = await mcpToken(clerk);
    const invoice = await salesInvoice(tx, w, { day: day('02-01'), amount: 40_000 });
    const [line] = await tx.salesInvoiceItem.findMany({ where: { salesInvoiceId: invoice!.id } });
    const args = { salesInvoiceId: invoice!.id, date: day('02-03'), items: [{ salesInvoiceItemId: line.id, quantity: 0.25 }] };
    // Queued as level Standar did before 13.K2: the route then asks for approval of the return itself.
    const { approvalId } = await queueToolCall({
      tool: getTool('sret_create')!, args, actor: { id: clerk.userId, fullName: 'IT-13F2', role: clerk.role, airaJabatan: null }, tokenName: 'it', tokenId: token.id, channel: null,
    });
    const file = await attach(token, 'approval_request', approvalId);
    const { forwardedTo } = (await approve(approver, approvalId)).body;
    expect(await placeOf(tx, file.id)).toBe(`approval_request ${forwardedTo}`);
    const own = await attach(token, 'approval_request', forwardedTo);
    expect((await mcp.api(approver, 'GET', `/approvals/requests/${forwardedTo}/context`)).body.requestAttachments).toHaveLength(2);
    expect((await approve(approver, forwardedTo)).body).toMatchObject({ ok: true, status: 'Approved', documentType: 'SalesReturn' });
    const { documentId } = await tx.approvalRequest.findUniqueOrThrow({ where: { id: forwardedTo } });
    for (const f of [file, own]) expect(await placeOf(tx, f.id)).toBe(`sales_return ${documentId}`);
    await reports(tx, [w.customerA.id]);
  }), 120_000);

  it('paying a payment request: on the journal, or on the Payment when it pays an invoice; also after Perlu Cek', withWorld(async ({ tx, w }) => {
    const [clerk, approver] = [await airaAccountant(tx, 'standard'), await airaAdmin(tx, 'read')];
    const token = await mcpToken(clerk);
    const type = await tx.paymentRequestType.create({ data: { code: `IT13F2-${Date.now()}`, name: 'IT-13F2 supplier', kind: 'VENDOR_PAYMENT' } });
    const requester = await createCapUser(tx, []);
    const asked = async (extra: object = {}) => {
      const pr = await createPaymentRequestInTx(tx, { id: requester.userId, role: requester.role, isSuperAdmin: false, isFinance: false }, {
        typeId: type.id, payeeKind: 'VENDOR', partyId: w.supplierA.id, payeeName: w.supplierA.name, purpose: 'IT-13F2', bankName: 'BCA', bankAccountNo: '1234567890',
        lines: [{ description: 'IT-13F2', amount: 75_000, expenseAccountId: w.accounts.expense.id }], ...extra,
      });
      await tx.paymentRequest.update({ where: { id: pr.id }, data: { status: 'APPROVED' } });
      const id = await queued(token, 'payreq_pay', { id: pr.id, cashAccountId: w.accounts.cash.id, paymentDate: day('03-05') });
      return { prId: pr.id, id, proof: await attach(token, 'approval_request', id, 'transfer.jpg') };
    };
    const paid = (id: string) => tx.paymentRequest.findUniqueOrThrow({ where: { id } });

    const plain = await asked();
    expect((await approve(approver, plain.id)).body).toMatchObject({ ok: true, status: 'Approved' });
    expect(await placeOf(tx, plain.proof.id)).toBe(`journal ${(await paid(plain.prId)).journalEntryId}`);

    const lost = await asked();
    mcp.fault = { kind: 'lost', path: '/payment-requests' };
    expect((await approve(approver, lost.id)).body).toMatchObject({ code: 'AIRA_NEEDS_CHECK' });
    expect((await mcp.api(approver, 'POST', `/approvals/requests/${lost.id}/resolve-check`, { outcome: 'sudah_tercatat' })).body).toMatchObject({ ok: true });
    expect(await placeOf(tx, lost.proof.id)).toBe(`journal ${(await paid(lost.prId)).journalEntryId}`);

    const bill = await purchaseInvoice(tx, w, { day: day('02-01'), amount: 75_000 });
    const linked = await asked({ purchaseInvoiceId: bill!.id, invoiceAmount: 75_000, lines: [] });
    const answer = (await approve(approver, linked.id)).body;
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, status: 'Approved' });
    const { paymentId, journalEntryId } = await paid(linked.prId);
    expect(journalEntryId).toBeNull();
    expect(await placeOf(tx, linked.proof.id)).toBe(`payment ${paymentId}`);
    await reports(tx, [w.supplierA.id]);
  }), 170_000);

  it('a request for a PO someone else made: its files reach the PO only when its requester may attach there', withWorld(async ({ tx, w }) => {
    const approver = await airaAdmin(tx, 'read');
    await tx.approvalRule.create({ data: { documentType: 'PurchaseOrder', minAmount: 1, requiredRole: approver.role } });
    const approvedFor = async (perms: Record<string, 'view' | 'edit'>) => {
      const asker = await createCapUser(tx, [], { perms: { approvals: 'edit', ...perms } });
      await tx.user.update({ where: { id: asker.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
      const token = await mcpToken(asker);
      const po = await submitPurchaseOrderInTx(tx, { date: day('03-10'), saveAs: 'draft', items: [{ itemName: 'IT-13F2', quantity: 1, unit: 'pcs', estimatedRate: 75_000 }] }, w.userId);
      const { request } = await ok(token, 'appr_request_create', { documentType: 'PurchaseOrder', documentId: po.id, documentNumber: po.poNumber, amount: 75_000 });
      const file = await attach(token, 'approval_request', request.id);
      // The maker submits it meanwhile.
      await tx.purchaseOrder.update({ where: { id: po.id }, data: { approvalStatus: PO_APPROVAL_PENDING } });
      expect((await approve(approver, request.id)).body).toMatchObject({ ok: true, status: 'Approved', documentType: 'PurchaseOrder' });
      return { token, file, po, request };
    };
    const outsider = await approvedFor({});
    expect((await mcp.call(outsider.token, 'att_upload', inline('purchase_order', outsider.po.id))).body).toMatchObject({ ok: false, status: 403 });
    expect(await placeOf(tx, outsider.file.id)).toBe(`approval_request ${outsider.request.id}`);
    const reader = await approvedFor({ purchase_order: 'view' });
    expect(await placeOf(tx, reader.file.id)).toBe(`approval_request ${reader.request.id}`);
    const buyer = await approvedFor({ purchase_order: 'edit' });
    expect(await placeOf(tx, buyer.file.id)).toBe(`purchase_order ${buyer.po.id}`);
  }), 120_000);

  it('Perlu Cek answered with "sudah tercatat": to the journal the lost run made; a rejected request keeps its files', withWorld(async ({ tx, w }) => {
    const [clerk, approver] = [await airaAccountant(tx, 'standard'), await airaAdmin(tx, 'read')];
    const token = await mcpToken(clerk);
    const id = await queued(token, 'je_create', journalArgs(w));
    const file = await attach(token, 'approval_request', id);
    mcp.fault = { kind: 'lost', path: '/journals' };
    expect((await approve(approver, id)).body).toMatchObject({ code: 'AIRA_NEEDS_CHECK' });
    expect(await placeOf(tx, file.id)).toBe(`approval_request ${id}`);
    const resolved = await mcp.api(approver, 'POST', `/approvals/requests/${id}/resolve-check`, { outcome: 'sudah_tercatat' });
    expect(resolved.body, JSON.stringify(resolved.body)).toMatchObject({ ok: true, status: 'Approved' });
    const { documentId } = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
    expect(await placeOf(tx, file.id)).toBe(`journal ${documentId}`);

    const other = await queued(token, 'je_create', { ...journalArgs(w), narration: 'IT-13F2 lain' });
    const stays = await attach(token, 'approval_request', other);
    expect((await mcp.api(approver, 'POST', `/approvals/requests/${other}/reject`, { notes: 'Nota tidak terbaca' })).body).toMatchObject({ ok: true });
    expect(await placeOf(tx, stays.id)).toBe(`approval_request ${other}`);
    await reports(tx);
  }), 120_000);
});

/** A cash and an expense account with a fiscal year, committed; removed after `fn`. */
async function committed(fn: (w: { db: PrismaClient; userId: string; newRow: () => Promise<{ draftId: string; rowId: string }> }) => Promise<void>): Promise<void> {
  const db = state.real!;
  const t = `IT-13F2-${Date.now().toString(36)}`;
  const account = (kind: string, type: 'ASSET' | 'EXPENSE') => db.account.create({ data: { name: `${t} ${kind}`, accountNumber: `${t}-${kind}`, accountType: type, rootType: type } });
  const [cash, expense] = [await account('KAS', 'ASSET'), await account('BEBAN', 'EXPENSE')];
  const mapping = await db.systemAccountMapping.create({ data: { role: 'CASH', accountId: cash.id, sortOrder: 991 } });
  const { id: userId } = await db.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
  const fy = await createFiscalYear(db as unknown as Tx, { year: Y });
  systemAccounts.invalidateCache();
  try {
    const newRow = async () => {
      const { draft } = await db.$transaction((tx) => createCashBookDraft(
        tx, { entryDate: day('04-01'), cashAccountId: cash.id, source: 'manual', rows: [{ description: `${t} ${Math.random()}`, keluar: 1_000, txnType: 'pengeluaran', accountId: expense.id }] }, { userId, via: 'ui' },
      ));
      return { draftId: draft.id, rowId: (await db.cashBookDraftRow.findFirstOrThrow({ where: { draftId: draft.id } })).id };
    };
    await fn({ db, userId, newRow });
  } finally {
    await db.cashBookDraft.deleteMany({ where: { cashAccountId: cash.id } });
    await db.$transaction(async (tx) => {
      for (const j of await tx.journalEntry.findMany({ where: { fiscalYearId: fy.id }, include: { items: true } })) await voidJournalInTx(tx, j);
    });
    await db.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
    await db.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } });
    await db.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
    await db.fiscalYear.delete({ where: { id: fy.id } });
    await db.systemAccountMapping.delete({ where: { id: mapping.id } });
    await db.account.deleteMany({ where: { id: { in: [cash.id, expense.id] } } });
    systemAccounts.invalidateCache();
  }
}

/** Runs `work` in a transaction that stays open, checks that `upload` waits for it, commits; what became of `upload`. */
async function whileOpen(db: PrismaClient, work: (holding: PrismaClient) => Promise<unknown>, upload: () => Promise<unknown>): Promise<unknown> {
  let reached = (): void => undefined;
  let release = (): void => undefined;
  const written = new Promise<void>((r) => { reached = r; });
  const mayCommit = new Promise<void>((r) => { release = r; });
  const holding = {
    $transaction: (fn: (tx: Tx) => Promise<unknown>, opts?: object) => db.$transaction(async (tx) => {
      const result = await fn(tx);
      reached();
      await mayCommit;
      return result;
    }, { timeout: 30_000, ...opts }),
  } as unknown as PrismaClient;
  const working = work(holding);
  try {
    await Promise.race([written, working]);
    const outcome = upload().catch((e: unknown) => e);
    expect(await Promise.race([outcome, new Promise((r) => { setTimeout(() => r('waiting'), 700); })])).toBe('waiting');
    release();
    await working;
    return await outcome;
  } finally {
    release();
    await working.catch(() => undefined);
  }
}

d('an upload at the same time as the decision (separate connections)', () => {
  const upload = (type: 'cash_book_draft_row' | 'approval_request', id: string, userId: string) => () =>
    addTransactionAttachments(type, id, userId, [{ buffer: photo, originalname: 'nota.jpg', mimetype: 'image/jpeg' }]);

  it('waits for a posting, a discard or an approval, and leaves no file on what is closed', async () => {
    await committed(async ({ db, userId, newRow }) => {
      const before = files();
      const posted = await newRow();
      expect(await whileOpen(db, (h) => postCashBookDraft(h, posted.draftId, userId), upload('cash_book_draft_row', posted.rowId, userId)))
        .toMatchObject({ message: 'Baris ini sudah diposting; lampirkan ke jurnalnya.' });

      const gone = await newRow();
      expect(await whileOpen(db, (h) => h.$transaction((tx) => discardCashBookDraft(tx, gone.draftId)), upload('cash_book_draft_row', gone.rowId, userId)))
        .toMatchObject({ message: expect.stringContaining('tidak bisa diubah lagi') });

      const request = await db.approvalRequest.create({ data: { documentType: 'PurchaseInvoice', status: 'Pending', requestedBy: userId, payload: {} } });
      try {
        expect(await whileOpen(db, (h) => h.$transaction((tx) => tx.approvalRequest.update({ where: { id: request.id }, data: { status: 'Approved' } })), upload('approval_request', request.id, userId)))
          .toMatchObject({ message: 'Pengajuan sudah diproses; lampirkan ke dokumennya.' });
      } finally {
        await db.approvalRequest.delete({ where: { id: request.id } });
      }
      expect(await db.transactionAttachment.count({ where: { referenceId: { in: [posted.rowId, gone.rowId, request.id] } } })).toBe(0);
      expect(files()).toEqual(before);
    });
  }, 120_000);
});
