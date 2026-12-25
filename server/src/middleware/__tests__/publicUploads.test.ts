/** /uploads is served without login: photos of assets are, document attachments never. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publicUploads } from '../publicUploads';

const dir = mkdtempSync(path.join(tmpdir(), 'uploads-'));
let server: http.Server;

beforeAll(async () => {
  for (const sub of ['ga/assets', 'attachments/2026/12', 'attachments-lain']) {
    mkdirSync(path.join(dir, sub), { recursive: true });
    writeFileSync(path.join(dir, sub, 'x.html'), 'isi');
  }
  const app = express();
  app.use('/uploads', publicUploads(dir, path.join(dir, 'attachments')));
  app.use((_req, res) => { res.status(200).send('SPA'); });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

/** http.request sends the path as it is; fetch would tidy it up first. */
const get = (url: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: url }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; }).on('end', () => resolve({ status: res.statusCode!, body }));
  }).on('error', reject);
});

describe('publicUploads', () => {
  it.each(['ga/assets', 'attachments-lain'])('serves %s', async (sub) => {
    expect(await get(`/uploads/${sub}/x.html`)).toEqual({ status: 200, body: 'isi' });
  });

  it.each(['attachments', '%61ttachments', 'Attachments', '/attachments', './attachments', 'ga/%2e%2e/attachments', 'ga/..%2Fattachments'])('does not serve %s', async (sub) => {
    const res = await get(`/uploads/${sub}/2026/12/x.html`);
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('isi');
  });
});
