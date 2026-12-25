/**
 * A file too large for a /mcp request goes through a signed link (plan step 13, PR-13.F1, fixture year
 * 2612): the link is asked for over HTTP on /mcp, the file is sent to /api/files with the ticket alone.
 * That route has no session and no audit layer of its own, so every right is checked again there.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
const dir = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/it-13f1-${process.pid}`;
  process.env.UPLOAD_DIR = path;
  delete process.env.PUBLIC_BASE_URL;
  return path;
});
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { McpHarness, airaAccountant, airaAdmin, inRollback, mcpToken, type McpToken, type Person } from '../helpers/mcpHarness';
import { createPaymentFlowWorld, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';
import { invalidatePermissionCache } from '../../services/permissionService';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2612;
const DAY = `${Y}-03-10`;
const MB = 1024 * 1024;
const mcp = new McpHarness();
let small: Buffer;
let photo: Buffer;

beforeAll(async () => {
  if (hasDb) await mcp.start();
  small = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#c08040' } }).jpeg().toBuffer();
  // A decodable JPG of exactly 4 MB: decoders stop at the end marker, and the size is what matters here.
  photo = Buffer.concat([small, Buffer.alloc(4 * MB - small.length)]);
});
afterAll(async () => {
  if (hasDb) await mcp.stop();
  rmSync(dir, { recursive: true, force: true });
});

const files = (): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name) : []);
const run = (fn: (tx: Tx) => Promise<void>) => () => inRollback(state, fn);

const journalArgs = (w: PaymentFlowWorld) => ({
  date: DAY, narration: 'IT-13F1 bensin', items: [{ accountId: w.accounts.expense.id, debit: 75_000, credit: 0 }, { accountId: w.accounts.rounding.id, debit: 0, credit: 75_000 }],
});
async function newJournal(tx: Tx, token: McpToken): Promise<string> {
  const answer = await mcp.call(token, 'je_create', journalArgs(await createPaymentFlowWorld(tx, Y)));
  expect(answer.body, answer.text).toMatchObject({ ok: true, status: 201 });
  return answer.body.data.id;
}

const ask = (token: McpToken, referenceId: string, extra: Record<string, unknown> = {}) =>
  mcp.call(token, 'att_upload_link', { referenceType: 'journal', referenceId, fileName: 'nota bensin.jpg', mimeType: 'image/jpeg', ...extra });
async function link(token: McpToken, referenceId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const answer = await ask(token, referenceId, extra);
  expect(answer.body, answer.text).toMatchObject({ ok: true, status: 200 });
  return answer.body.data.url;
}
async function send(url: string, body: BodyInit | Buffer, init: RequestInit & { duplex?: 'half' } = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(mcp.base + url, { method: 'PUT', body: body as BodyInit, ...init });
  return { status: res.status, body: await res.json() };
}
const attached = (tx: Tx, referenceId: string) => tx.transactionAttachment.findMany({ where: { referenceId } });

d('att_upload_link', () => {
  it('level Langsung: a 4 MB photo no /mcp request can carry reaches its journal and the audit trail', run(async (tx) => {
    await setCutoverDay(tx, `${Y}-01-01`);
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const id = await newJournal(tx, token);
    const inline = { referenceType: 'journal', referenceId: id, fileName: 'nota bensin.jpg', contentBase64: photo.toString('base64') };
    expect((await mcp.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'att_upload', arguments: inline } })).status).toBe(413);

    const answer = await ask(token, id, { fileSize: photo.length });
    expect(answer.body.data).toMatchObject({ method: 'PUT', mimeType: 'image/jpeg', maxBytes: 4 * MB, expiresInSeconds: 300, oneTimeUse: true, warning: expect.stringContaining('PUBLIC_BASE_URL') });
    const { url } = answer.body.data;
    const sent = await send(url, photo, { headers: { 'user-agent': 'uji-unggah' } });
    expect(sent, JSON.stringify(sent.body)).toMatchObject({ status: 201, body: { referenceType: 'journal', referenceId: id, fileName: 'nota bensin.jpg' } });
    expect(Object.keys(sent.body)).not.toContain('filePath');

    const [row, ...others] = await attached(tx, id);
    expect(others).toEqual([]);
    expect(row).toMatchObject({ id: sent.body.id, uploadedBy: admin.userId, fileName: 'nota bensin.jpg' });
    expect(files()).toContain(row.storedName);
    const audits = await tx.auditLog.findMany({ where: { userId: admin.userId, entityId: row.id } });
    expect(audits).toHaveLength(1);
    const { name } = await tx.mcpToken.findUniqueOrThrow({ where: { id: token.id } });
    expect(audits[0]).toMatchObject({
      action: 'CREATE', entityType: 'attachments', via: 'mcp', userAgent: 'uji-unggah',
      viaMeta: { token: name, channel: 'cli', tool: 'att_upload_link', approvalId: null }, newValues: { id: row.id, referenceId: id },
    });

    // The 201 may have been lost on its way: the answer to a repeat never sounds as if nothing was stored.
    expect(await send(url, photo)).toMatchObject({ status: 410, body: { code: 'UPLOAD_LINK_USED', error: expect.stringMatching(/mungkin sudah terlampir.*att_list/) } });
    expect((await mcp.call(token, 'att_list', { referenceType: 'journal', referenceId: id })).body.data).toHaveLength(1);
    expect(await tx.approvalRequest.count({ where: { requestedBy: admin.userId } })).toBe(0);
    await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01`, agingParties: [] });
  }), 120_000);

  it('refuses a file that is too large, of another type, or not sent as it is; nothing is stored and the link still works', run(async (tx) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const id = await newJournal(tx, token);
    const before = files();
    const url = await link(token, id);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer();
    const over = Buffer.concat([photo, Buffer.alloc(MB + 1)]);
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(small)], { type: 'image/jpeg' }), 'nota.jpg');
    const chunked = new Blob([new Uint8Array(over)]).stream();

    expect(await send(url, over)).toMatchObject({ status: 413, body: { code: 'UPLOAD_TOO_LARGE' } });
    expect(await send(url, chunked, { duplex: 'half' })).toMatchObject({ status: 413, body: { code: 'UPLOAD_TOO_LARGE' } });
    expect(await send(url, png, { headers: { 'content-type': 'image/jpeg' } })).toMatchObject({ status: 400, body: { code: 'UPLOAD_TYPE_MISMATCH' } });
    expect(await send(url, Buffer.from('bukan gambar'))).toMatchObject({ status: 400, body: { code: 'UPLOAD_TYPE_MISMATCH' } });
    expect(await send(url, Buffer.alloc(0))).toMatchObject({ status: 400 });
    expect(await send(url, form)).toMatchObject({ status: 415, body: { code: 'UPLOAD_NOT_RAW' } });
    expect(await send(url, '{"file":"x"}', { headers: { 'content-type': 'application/json' } })).toMatchObject({ status: 415, body: { code: 'UPLOAD_NOT_RAW' } });
    // The size the agent named is the limit of its link.
    expect(await send(await link(token, id, { fileSize: 100 }), small)).toMatchObject({ status: 413 });
    for (const bad of [{ fileSize: 5 * MB + 1 }, { mimeType: 'application/zip' }]) expect((await ask(token, id, bad)).isError, JSON.stringify(bad)).toBe(true);
    expect(await attached(tx, id)).toEqual([]);
    expect(files()).toEqual(before);

    expect(await send(url, small, { method: 'POST' })).toMatchObject({ status: 201 });
    expect(files()).toHaveLength(before.length + 1);
  }), 120_000);

  it('refuses a page or script dressed as an image; no file is left behind', run(async (tx) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const id = await newJournal(tx, token);
    const before = files();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fakes: [fileName: string, mimeType: string, body: Buffer][] = [
      ['nota.html', 'image/webp', Buffer.from('RIFF0000WEBP<script src=/uploads/x.js></script>')],
      ['a.js', 'image/webp', Buffer.from('RIFF/***WEBP*/=1;fetch("/api/users")')],
      ['nota.svg', 'image/png', Buffer.concat([png, Buffer.from('<svg onload="x()"/>')])],
      ['nota.jpg', 'image/jpeg', small.subarray(0, 200)],
    ];
    for (const [fileName, mimeType, body] of fakes) {
      const url = await link(token, id, { fileName, mimeType });
      expect(await send(url, body), fileName).toMatchObject({ status: 400, body: { code: 'UPLOAD_TYPE_MISMATCH' } });
    }
    expect(await attached(tx, id)).toEqual([]);
    expect(files()).toEqual(before);
  }), 120_000);

  it('follows the settings and token limits of the tool it stands in for, also at level Langsung', run(async (tx) => {
    const person = await airaAdmin(tx, 'direct');
    const token = await mcpToken(person);
    const id = await newJournal(tx, token);
    const type = await tx.paymentRequestType.findFirstOrThrow();
    const request = await tx.paymentRequest.create({ data: { number: `IT-13F1-${Date.now()}`, requesterId: person.userId, typeId: type.id, payeeName: 'IT', purpose: 'IT-13F1', totalAmount: 75_000 } });
    const targets: Record<'att_upload' | 'payreq_attachment_add', [string, Record<string, unknown>]> = { att_upload: [id, {}], payreq_attachment_add: [request.id, { referenceType: 'payment_request' }] };
    const other = { att_upload: 'payreq_attachment_add', payreq_attachment_add: 'att_upload' } as const;
    for (const tool of ['att_upload', 'payreq_attachment_add'] as const) {
      for (const setting of [{ enabled: false }, { enabled: true, tier: 'must_approve' }]) {
        const early = await link(token, ...targets[tool]);
        await tx.aiToolConfig.create({ data: { toolName: tool, ...setting } });
        const what = `${tool} ${JSON.stringify(setting)}`;
        expect((await ask(token, ...targets[tool])).body, what).toMatchObject({ ok: false, status: 403, error: expect.stringContaining(tool) });
        expect(await send(early, small), what).toMatchObject({ status: 403, body: { code: 'UPLOAD_NOT_ALLOWED' } });
        await link(token, ...targets[other[tool]]);
        await tx.aiToolConfig.deleteMany();
      }
    }
    await tx.mcpToken.update({ where: { id: token.id }, data: { allowedToolsets: ['sistem'] } });
    expect((await ask(token, ...targets.payreq_attachment_add)).body).toMatchObject({ ok: false, status: 403 });
    expect(await send(await link(token, id), small)).toMatchObject({ status: 201 });
    expect(await tx.paymentRequestAttachment.count({ where: { paymentRequestId: request.id } })).toBe(0);
  }), 120_000);

  it('set to must_approve: refused at once instead of queued, since no approval can hand the link to the agent', run(async (tx) => {
    const id = await newJournal(tx, await mcpToken(await airaAdmin(tx, 'direct')));
    const refusal = { ok: false, code: 'UPLOAD_LINK_NOT_DELIVERABLE', error: expect.stringMatching(/att_upload_link.*tidak bisa dikirim sesudah disetujui.*layar Entaris/) };
    for (const person of [await airaAdmin(tx, 'direct'), await airaAccountant(tx, 'standard')]) {
      const token = await mcpToken(person);
      const early = await link(token, id);
      await tx.aiToolConfig.create({ data: { toolName: 'att_upload_link', enabled: true, tier: 'must_approve' } });
      const args = { referenceType: 'journal', referenceId: id, fileName: 'nota.jpg', mimeType: 'image/jpeg' };
      const answer = await ask(token, id, { idempotencyKey: `IT-13F1-${person.userId}` });
      expect(answer.body, answer.text).toMatchObject(refusal);
      expect((await mcp.call(token, 'pratinjau_tool', { tool: 'att_upload_link', args })).body).toMatchObject(refusal);
      expect(await tx.approvalRequest.count({ where: { requestedBy: person.userId } })).toBe(0);
      expect(await tx.mcpCallLog.findFirstOrThrow({ where: { tokenId: token.id, tool: 'att_upload_link', decision: { not: 'allowed' } } })).toMatchObject({ decision: 'denied', error: 'answer_not_deliverable', httpStatus: 403 });
      // A link made before the setting ends with it.
      expect(await send(early, small)).toMatchObject({ status: 403, body: { code: 'UPLOAD_NOT_ALLOWED' } });
      await tx.aiToolConfig.deleteMany();
      expect(await send(early, small)).toMatchObject({ status: 201 });
    }
    expect(await attached(tx, id)).toHaveLength(2);
  }), 120_000);

  it('one link takes one file, also when it is sent twice at once', run(async (tx) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const id = await newJournal(tx, token);
    const url = await link(token, id);
    const sent = await Promise.all([send(url, small), send(url, small), send(url, small)]);
    expect(sent.map((r) => r.status).sort()).toEqual([201, 410, 410]);
    expect(await attached(tx, id)).toHaveLength(1);
  }), 120_000);

  it('a download link does not upload and an upload link does not download', run(async (tx) => {
    const token = await mcpToken(await airaAdmin(tx, 'direct'));
    const id = await newJournal(tx, token);
    const { body: { id: attachmentId } } = await send(await link(token, id), small);
    const before = files();
    const down: string = (await mcp.call(token, 'att_download_link', { attachmentId })).body.data.url;
    expect(await send(down.replace('/dl/', '/ul/'), small)).toMatchObject({ status: 401, body: { code: 'UPLOAD_LINK_INVALID' } });
    const up = await link(token, id);
    expect((await fetch(mcp.base + up.replace('/ul/', '/dl/'))).status).toBe(401);
    expect((await send(up.replace('/ul/', '/ul/x'), small)).status).toBe(401);
    expect(files()).toEqual(before);
    expect((await fetch(mcp.base + down)).status).toBe(200);
  }), 120_000);

  it('what was allowed when the link was made is checked again when the file arrives', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const id = await newJournal(tx, await mcpToken(admin));
    const person = await airaAccountant(tx, 'direct');
    const token = await mcpToken(person);
    const before = files();
    const role = await tx.role.findUniqueOrThrow({ where: { key: person.role } });
    const onUser = (off: object, on: object) => [() => tx.user.update({ where: { id: person.userId }, data: off }), () => tx.user.update({ where: { id: person.userId }, data: on })];
    const onToken = (off: object, on: object) => [() => tx.mcpToken.update({ where: { id: token.id }, data: off }), () => tx.mcpToken.update({ where: { id: token.id }, data: on })];
    const mayEdit = (canEdit: boolean) => async () => {
      await tx.rolePermission.updateMany({ where: { roleId: role.id, module: 'journal' }, data: { canEdit } });
      invalidatePermissionCache();
    };
    const cases: Record<string, [status: number, ...(() => Promise<unknown>)[]]> = {
      'AIRA switched off': [503, () => tx.aiSetting.updateMany({ data: { agenticEnabled: false } }), () => tx.aiSetting.updateMany({ data: { agenticEnabled: true } })],
      'token revoked': [403, ...onToken({ revokedAt: new Date() }, { revokedAt: null })],
      'token expired': [403, ...onToken({ expiresAt: new Date(Date.now() - 1000) }, { expiresAt: null })],
      'token limited to other people': [403, ...onToken({ allUsers: false, allowedUserIds: [admin.userId] }, { allUsers: true, allowedUserIds: [] })],
      'token limited to reading': [403, ...onToken({ maxTier: 'read' }, { maxTier: null })],
      'AIRA access withdrawn': [403, ...onUser({ airaEnabled: false }, { airaEnabled: true })],
      'level Baca saja': [403, ...onUser({ airaTier: 'read' }, { airaTier: 'direct' })],
      'account deactivated': [403, ...onUser({ isActive: false }, { isActive: true })],
      'right on the document withdrawn': [403, mayEdit(false), mayEdit(true)],
      'tool switched off': [403, () => tx.aiToolConfig.create({ data: { toolName: 'att_upload_link', enabled: false } }), () => tx.aiToolConfig.deleteMany()],
    };
    for (const [name, [status, off, on]] of Object.entries(cases)) {
      const url = await link(token, id);
      await off();
      const refused = await send(url, small);
      expect(refused.status, `${name}: ${JSON.stringify(refused.body)}`).toBe(status);
      await on();
    }
    expect(await attached(tx, id)).toEqual([]);
    expect(files()).toEqual(before);

    // Withdrawn while the file is on its way: the second check, after the last byte, refuses it.
    const url = await link(token, id);
    const late = await new Promise<number>((resolve, reject) => {
      const req = http.request(mcp.base + url, { method: 'PUT', headers: { 'content-length': small.length } }, (res) => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
      req.write(small.subarray(0, 100));
      setTimeout(() => { void tx.mcpToken.update({ where: { id: token.id }, data: { revokedAt: new Date() } }).then(() => req.end(small.subarray(100)), reject); }, 500);
    });
    expect(late).toBe(403);
    expect(await attached(tx, id)).toEqual([]);
    expect(files()).toEqual(before);
  }), 120_000);

  it('level Standar gets the link at once; Baca saja, a missing right and a session of the screen do not', run(async (tx) => {
    const id = await newJournal(tx, await mcpToken(await airaAdmin(tx, 'direct')));
    const clerk = await airaAccountant(tx, 'standard');
    expect(await send(await link(await mcpToken(clerk), id), small)).toMatchObject({ status: 201 });
    expect(await tx.approvalRequest.count({ where: { requestedBy: clerk.userId } })).toBe(0);

    const refused = async (person: Person) => (await ask(await mcpToken(person), id)).text;
    expect(await refused(await airaAccountant(tx, 'read'))).toContain('hanya mengizinkan tool baca');
    const outsider = await createCapUser(tx, [], { perms: { journal: 'view' } });
    await tx.user.update({ where: { id: outsider.userId }, data: { airaEnabled: true, airaTier: 'direct' } });
    expect(await refused(outsider)).toContain('Akses ditolak');
    const body = { referenceType: 'journal', referenceId: id, fileName: 'n.jpg', mimeType: 'image/jpeg' };
    expect(await mcp.api(clerk, 'POST', '/attachments/upload-link', body)).toMatchObject({ status: 403, body: { code: 'UPLOAD_LINK_AGENT_ONLY' } });
  }), 120_000);

  it('a receipt goes to the payment request of the person, only while it may be edited', run(async (tx) => {
    const type = await tx.paymentRequestType.findFirstOrThrow();
    const [person, other] = [await airaAccountant(tx, 'standard'), await airaAccountant(tx, 'direct')];
    const request = await tx.paymentRequest.create({ data: { number: `IT-13F1-${Date.now()}`, requesterId: person.userId, typeId: type.id, payeeName: 'IT', purpose: 'IT-13F1', totalAmount: 75_000 } });
    const token = await mcpToken(person);
    const where = { referenceType: 'payment_request' };
    expect(await send(await link(token, request.id, where), small)).toMatchObject({ status: 201, body: { referenceType: 'payment_request' } });
    const used = await link(token, request.id, { ...where, idempotencyKey: 'IT-13F1-dua' });
    expect((await send(used, small)).status).toBe(201);
    expect(await send(used, small)).toMatchObject({ status: 410, body: { error: expect.stringContaining('payreq_get') } });
    expect(await tx.paymentRequestAttachment.findMany({ where: { paymentRequestId: request.id } })).toMatchObject([{ scope: 'REQUEST', uploadedBy: person.userId }, { scope: 'REQUEST' }]);
    expect((await ask(await mcpToken(other), request.id, where)).body).toMatchObject({ ok: false, status: 404 });

    const url = await link(token, request.id, where);
    await tx.paymentRequest.update({ where: { id: request.id }, data: { status: 'PENDING_FINANCE' } });
    expect((await send(url, small)).status).toBe(400);
    expect(await tx.paymentRequestAttachment.count({ where: { paymentRequestId: request.id } })).toBe(2);
  }), 120_000);

  it('the ticket is in the first answer only: not in the audit trail, the retry store or the call history', run(async (tx) => {
    const admin = await airaAdmin(tx, 'direct');
    const token = await mcpToken(admin);
    const id = await newJournal(tx, token);
    const url = await link(token, id, { idempotencyKey: 'IT-13F1' });
    const ticket = url.split('/').pop()!;
    const again = await ask(token, id, { idempotencyKey: 'IT-13F1' });
    expect(again.body).toMatchObject({ ok: true, replayed: true, data: { url: '/api/files/ul/[REDACTED]' } });
    const { body: { id: attachmentId } } = await send(url, small);
    const down = (await mcp.call(token, 'att_download_link', { attachmentId })).body.data.url.split('/').pop();
    const stored = JSON.stringify([
      await tx.auditLog.findMany({ where: { userId: admin.userId } }), await tx.idempotencyKey.findMany({ where: { userId: admin.userId } }), await tx.mcpCallLog.findMany({ where: { tokenId: token.id } }),
    ]);
    expect(stored).toContain('/api/files/ul/[REDACTED]');
    for (const secret of [ticket, down]) expect(stored).not.toContain(secret);
  }), 120_000);
});
