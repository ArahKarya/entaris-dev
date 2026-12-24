/** The database went away while an uploaded file was recorded: the answer says so, and the link takes no second file. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

process.env.MCP_SECRET_KEY = 'x'.repeat(32);
const add = vi.hoisted(() => vi.fn());
vi.mock('../../lib/prisma', () => ({ prisma: {} }));
vi.mock('../../lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../mcp/uploadGate', () => ({ UPLOAD_LINK_TOOL: 'att_upload_link', checkUploader: async () => ({ ok: true, role: 'Admin', tokenName: 't' }) }));
vi.mock('../attachmentAccess', () => ({ ATTACHMENT_REF_TYPES: ['journal'], isAttachmentRefType: () => true, checkAttachmentAccess: async () => ({ ok: true }) }));
vi.mock('../transactionAttachments', () => ({ TX_MAX_FILE_SIZE: 100, checkReference: async () => ({ ok: true }), addTransactionAttachments: add }));
vi.mock('../documentPdf', () => ({ resolveDocumentPdf: vi.fn() }));

import filesRoutes from '../../routes/files';
import { fileTicketSecret, signUploadTicket } from '../fileTicket';
import { StoreOutcomeUnknownError } from '../paymentRequestAttachments';

let server: http.Server;
beforeAll(async () => {
  server = http.createServer(express().use('/api/files', filesRoutes));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});
afterAll(() => new Promise((r) => server.close(r)));

it('answers UPLOAD_UNCERTAIN once, then UPLOAD_LINK_USED, both naming the tool to check with', async () => {
  add.mockRejectedValue(new StoreOutcomeUnknownError(new Error('connection lost')));
  const ticket = signUploadTicket(fileTicketSecret(), { uid: 'u', tokenId: 't', channel: null, approvalId: null, refType: 'journal', ref: 'j', fn: 'n.pdf', mime: 'application/pdf', max: 100 });
  const send = async () => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/files/ul/${ticket}`, { method: 'PUT', body: '%PDF-1.4' });
    return { status: res.status, body: await res.json() };
  };
  expect(await send()).toMatchObject({ status: 503, body: { code: 'UPLOAD_UNCERTAIN', error: expect.stringContaining('att_list') } });
  expect(await send()).toMatchObject({ status: 410, body: { code: 'UPLOAD_LINK_USED', error: expect.stringContaining('att_list') } });
  expect(add).toHaveBeenCalledTimes(1);
});
