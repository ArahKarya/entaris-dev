import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CELL_MAX_CHARS, offsetPages, sendExcel, writeExcel, type Row } from '../excelFile';

let dir: string;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'excel-test-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function* pagesOf(...pages: Row[][]) { yield* pages; }

async function read(file: string) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb.worksheets.map((s) => ({ name: s.name, rows: s.getSheetValues().slice(1).map((r) => (r as unknown[]).slice(1)) }));
}

/** An Express response as far as sendExcel uses it. */
function response() {
  const chunks: Buffer[] = [];
  const headers: Record<string, unknown> = {};
  const res = new Writable({ write(chunk, _enc, done) { chunks.push(chunk); done(); } });
  Object.assign(res, { headersSent: false, setHeader: (k: string, v: unknown) => { headers[k] = v; } });
  return { res: res as unknown as Response, headers, body: () => Buffer.concat(chunks) };
}
const db = { $transaction: (fn: (tx: unknown) => unknown) => fn({}) } as unknown as PrismaClient;

describe('offsetPages', () => {
  it('reads on until a page is not full, with no limit on the number of rows', async () => {
    const all = Array.from({ length: 25_001 }, (_, i) => i);
    const load = vi.fn(async (skip: number, take: number) => all.slice(skip, skip + take));
    const seen: number[] = [];
    for await (const page of offsetPages(load, 5_000)) seen.push(...page);
    expect(seen).toEqual(all);
    expect(load).toHaveBeenCalledTimes(6);
  });
});

describe('writeExcel', () => {
  it('writes the headers in bold and every row, numbers as numbers', async () => {
    const file = path.join(dir, 'a.xlsx');
    expect(await writeExcel(file, ['Nomor', 'Jumlah'], pagesOf([['A-1', 10.5]], [['=1+1', 0]]))).toBe(2);
    expect(await read(file)).toEqual([{ name: 'Report', rows: [['Nomor', 'Jumlah'], ['A-1', 10.5], ['=1+1', 0]] }]);
  });

  it('goes on in a next sheet, with its own header, when a sheet is full', async () => {
    const file = path.join(dir, 'b.xlsx');
    await writeExcel(file, ['N'], pagesOf([[1], [2], [3]], [[4], [5]]), 3);
    expect(await read(file)).toEqual([
      { name: 'Report', rows: [['N'], [1], [2]] }, { name: 'Report 2', rows: [['N'], [3], [4]] }, { name: 'Report 3', rows: [['N'], [5]] },
    ]);
  });

  it('shortens a text longer than an Excel cell holds', async () => {
    const file = path.join(dir, 'c.xlsx');
    await writeExcel(file, ['T'], pagesOf([['x'.repeat(40_000)]]));
    const text = (await read(file))[0].rows[1][0] as string;
    expect([text.length, text.endsWith('…')]).toEqual([CELL_MAX_CHARS, true]);
  });

  it('fails instead of waiting forever when the file cannot be written', async () => {
    await expect(writeExcel(path.join(dir, 'missing', 'd.xlsx'), ['N'], pagesOf([[1]]))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 3_000);

  it('stops reading rows once writing has failed', async () => {
    const read = vi.fn();
    async function* slow(): AsyncGenerator<Row[]> {
      for (let i = 0; i < 20; i += 1) { read(); await new Promise((done) => setTimeout(done, 20)); yield [[i]]; }
    }
    await expect(writeExcel(path.join(dir, 'missing', 'e.xlsx'), ['N'], slow())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(read.mock.calls.length).toBeLessThan(20);
  }, 3_000);
});

describe('sendExcel', () => {
  const tempDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith('entaris-export-'));

  it('sends the finished file and removes it', async () => {
    const before = tempDirs();
    const r = response();
    await sendExcel(r.res, db, { fileName: 'list', headers: ['N'], rows: () => pagesOf([[1]]) });
    expect(r.headers).toMatchObject({ 'Content-Disposition': 'attachment; filename="list.xlsx"', 'Content-Length': r.body().length });
    expect(tempDirs()).toEqual(before);
  });

  it('a failure halfway sends nothing: the route answers with an error, not with half a file', async () => {
    const r = response();
    async function* broken(): AsyncGenerator<Row[]> { yield [[1]]; throw new Error('db gone'); }
    await expect(sendExcel(r.res, db, { fileName: 'list', headers: ['N'], rows: broken })).rejects.toThrow('db gone');
    expect(r.body().length).toBe(0);
    expect(r.headers).toEqual({});
  });

  it('stops reading when the browser has closed the connection', async () => {
    const r = response();
    const read = vi.fn();
    async function* long(): AsyncGenerator<Row[]> { for (let i = 0; i < 5; i += 1) { read(); if (i === 1) (r.res as unknown as Writable).destroy(); yield [[i]]; } }
    await sendExcel(r.res, db, { fileName: 'list', headers: ['N'], rows: long });
    expect(read).toHaveBeenCalledTimes(2);
  });
});
