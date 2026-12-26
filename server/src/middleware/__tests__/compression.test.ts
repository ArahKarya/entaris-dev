import express from 'express';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveClient } from '../../lib/serveClient';
import { compressApi } from '../compression';

const ROWS = Array.from({ length: 300 }, (_, i) => ({ id: i, name: `Pelanggan ${i}` }));
const SCRIPT = 'export const answer = 42;\n'.repeat(200);

let root: string;
let server: http.Server;
let releaseStream: () => void = () => {};

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

/** Plain http: unlike fetch it shows the bytes as they travel. */
function get(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    http.request({ port, path: url, method, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject).end();
  });
}

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'client-'));
  mkdirSync(path.join(root, 'assets'));
  writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Entaris</title>');
  writeFileSync(path.join(root, 'assets', 'page-abc.js'), SCRIPT);
  writeFileSync(path.join(root, 'assets', 'font-abc.woff2'), Buffer.alloc(3000, 7));

  const app = express();
  app.use('/api', compressApi);
  app.get('/api/rows', (_req, res) => { res.json(ROWS); });
  app.get('/api/sent', (_req, res) => { res.json(ROWS); res.locals.sent = res.headersSent; app.locals.sent = res.headersSent; });
  app.get('/api/small', (_req, res) => { res.json({ ok: true }); });
  app.get('/api/file', (_req, res) => { res.type('application/pdf').send(Buffer.alloc(4000, 1)); });
  app.get('/api/stream', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform' });
    res.write('event: delta\ndata: "satu"\n\n');
    releaseStream = () => res.end(`event: done\ndata: "${'x'.repeat(4000)}"\n\n`);
  });
  app.use(serveClient(root));
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
});

afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const GZIP = { 'accept-encoding': 'gzip, deflate, br' };

describe('compressApi', () => {
  it('sends a large JSON answer gzipped, with the same content', async () => {
    const answer = await get('/api/rows', GZIP);
    expect(answer.headers['content-encoding']).toBe('gzip');
    expect(answer.headers.vary).toMatch(/accept-encoding/i);
    expect(answer.body.length).toBeLessThan(JSON.stringify(ROWS).length / 3);
    expect(JSON.parse(gunzipSync(answer.body).toString())).toEqual(ROWS);
  });

  it('leaves small answers, binary files and clients without gzip alone', async () => {
    expect((await get('/api/small', GZIP)).headers['content-encoding']).toBeUndefined();
    const pdf = await get('/api/file', GZIP);
    expect(pdf.headers['content-encoding']).toBeUndefined();
    expect(pdf.body.length).toBe(4000);
    const plain = await get('/api/rows');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(plain.body.toString())).toEqual(ROWS);
  });

  it('answers 304 to a known ETag', async () => {
    const { etag } = (await get('/api/rows', GZIP)).headers;
    const again = await get('/api/rows', { ...GZIP, 'if-none-match': String(etag) });
    expect(again.status).toBe(304);
    expect(again.headers['content-encoding']).toBeUndefined();
  });

  it('counts the answer as sent right after res.json', async () => {
    await get('/api/sent', GZIP);
    expect((server.listeners('request')[0] as express.Express).locals.sent).toBe(true);
  });

  it('never touches a streamed answer: each part arrives when it is written', async () => {
    const { port } = server.address() as AddressInfo;
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ port, path: '/api/stream', headers: GZIP }, resolve).on('error', reject);
    });
    expect(res.headers['content-encoding']).toBeUndefined();
    const first = await new Promise<Buffer>((resolve) => res.once('data', resolve));
    expect(first.toString()).toBe('event: delta\ndata: "satu"\n\n');
    releaseStream();
    const rest = await new Promise<string>((resolve) => {
      let text = '';
      res.on('data', (d: Buffer) => { text += d.toString(); });
      res.on('end', () => resolve(text));
    });
    expect(rest).toContain('event: done');
  });
});

describe('serveClient', () => {
  it('sends scripts compressed and keeps their one-year cache', async () => {
    const br = await get('/assets/page-abc.js', GZIP);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-type']).toContain('javascript');
    expect(br.headers['cache-control']).toContain('immutable');
    expect(brotliDecompressSync(br.body).toString()).toBe(SCRIPT);
    const gz = await get('/assets/page-abc.js', { 'accept-encoding': 'gzip' });
    expect(gunzipSync(gz.body).toString()).toBe(SCRIPT);
    const plain = await get('/assets/page-abc.js');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers['cache-control']).toContain('immutable');
    expect(plain.body.toString()).toBe(SCRIPT);
  });

  it('sends fonts as they are', async () => {
    const font = await get('/assets/font-abc.woff2', GZIP);
    expect(font.headers['content-type']).toBe('font/woff2');
    expect(font.headers['content-encoding']).toBeUndefined();
    expect(font.headers['cache-control']).toContain('immutable');
  });

  it('answers 404 for a missing asset and the app for a page address', async () => {
    const missing = await get('/assets/files/inter.woff2', GZIP);
    expect(missing.status).toBe(404);
    expect(missing.body.toString()).not.toContain('<!doctype');
    expect((await get('/assets/gone-123.js', GZIP)).status).toBe(404);
    const page = await get('/sales-orders', GZIP);
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toContain('no-store');
    expect(page.body.toString()).toContain('Entaris');
  });

  it('does not leave the client folder', async () => {
    const answer = await get('/assets/..%2f..%2fpackage.js', GZIP);
    expect(answer.status).toBe(404);
  });
});
