/**
 * Excel files the server builds from its own query, without a row limit (finding 73). Rows are written
 * to a temporary file page by page, so memory holds one page and not the whole list; the file is sent
 * only when it is complete, so a failure is an ordinary error answer and never a short file that looks
 * whole. All pages of one file read the same REPEATABLE READ snapshot.
 */
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import { Prisma, type PrismaClient } from '@prisma/client';
import { logger } from '../../lib/logger';

type Tx = Prisma.TransactionClient;

export type Cell = string | number;
export type Row = readonly Cell[];
export type Pages<T> = AsyncIterable<readonly T[]>;

/** Rows of one Excel sheet, the header included; the rest goes on to a next sheet. */
export const SHEET_MAX_ROWS = 1_048_576;
/** Characters Excel accepts in one cell; a longer text makes it report a damaged file. */
export const CELL_MAX_CHARS = 32_767;
/** Rows read per query. */
export const EXPORT_PAGE_SIZE = 1_000;
const EXPORT_TIMEOUT_MS = 10 * 60_000;
const COLUMN_WIDTH = 20;
const CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const cell = (value: Cell): Cell =>
  typeof value === 'string' && value.length > CELL_MAX_CHARS ? `${value.slice(0, CELL_MAX_CHARS - 1)}…` : value;

/** Reads a list with `load(skip, take)` until a page is not full. */
export async function* offsetPages<T>(load: (skip: number, take: number) => Promise<readonly T[]>, size = EXPORT_PAGE_SIZE): Pages<T> {
  for (let skip = 0; ; skip += size) {
    const rows = await load(skip, size);
    if (rows.length > 0) yield rows;
    if (rows.length < size) return;
  }
}

/** Adds the rows page by page and returns how many there were. */
async function addRows(workbook: ExcelJS.stream.xlsx.WorkbookWriter, headers: readonly string[], pages: Pages<Row>, sheetMaxRows: number): Promise<number> {
  const addSheet = (n: number) => {
    const sheet = workbook.addWorksheet(n === 1 ? 'Report' : `Report ${n}`);
    sheet.columns = headers.map(() => ({ width: COLUMN_WIDTH }));
    const header = sheet.addRow([...headers]);
    header.font = { bold: true };
    header.commit();
    return sheet;
  };
  let sheets = 1;
  let sheet = addSheet(sheets);
  let onSheet = 1;
  let total = 0;
  for await (const rows of pages) {
    for (const row of rows) {
      if (onSheet >= sheetMaxRows) {
        sheet.commit();
        sheets += 1;
        sheet = addSheet(sheets);
        onSheet = 1;
      }
      sheet.addRow(row.map(cell)).commit();
      onSheet += 1;
      total += 1;
    }
  }
  sheet.commit();
  return total;
}

/** Throws the write error of the file, if there was one, before the next page is read. */
async function* whileWritable<T>(output: WriteStream, pages: Pages<T>): Pages<T> {
  for await (const page of pages) {
    if (output.errored) throw output.errored;
    yield page;
  }
}

/** Writes the rows to an .xlsx file at `file` and returns how many there were. */
export async function writeExcel(file: string, headers: readonly string[], pages: Pages<Row>, sheetMaxRows = SHEET_MAX_ROWS): Promise<number> {
  const output = createWriteStream(file);
  // ExcelJS listens for errors only at the very end: one before that (a full disk) would leave commit() waiting forever.
  const failed = new Promise<never>((_, reject) => { output.on('error', reject); });
  failed.catch(() => undefined);
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: output, useStyles: true, useSharedStrings: false });
  try {
    const total = await addRows(workbook, headers, whileWritable(output, pages), sheetMaxRows);
    await Promise.race([workbook.commit(), failed]);
    return total;
  } catch (error) {
    output.destroy();
    throw error;
  }
}

export interface ExcelExport {
  fileName: string;
  headers: readonly string[];
  /** The rows, read on `tx`. */
  rows: (tx: Tx) => Pages<Row>;
}

class ClientGone extends Error {}

/** Stops the reading when the person has gone away. */
async function* whileConnected<T>(res: Response, pages: Pages<T>): Pages<T> {
  for await (const page of pages) {
    if (res.destroyed) throw new ClientGone();
    yield page;
  }
}

/** Builds the file and sends it. A throw before the answer starts is the route's to answer. */
export async function sendExcel(res: Response, db: PrismaClient, spec: ExcelExport): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'entaris-export-'));
  const file = path.join(dir, 'export.xlsx');
  try {
    await db.$transaction((tx) => writeExcel(file, spec.headers, whileConnected(res, spec.rows(tx))), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: EXPORT_TIMEOUT_MS,
    });
    res.setHeader('Content-Type', CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${spec.fileName}.xlsx"`);
    res.setHeader('Content-Length', (await stat(file)).size);
    await pipeline(createReadStream(file), res);
  } catch (error) {
    // Nobody is left to answer: the browser closed the connection, or the download broke off.
    if (!res.destroyed && !res.headersSent) throw error;
    logger.info({ error, file: spec.fileName }, 'Excel export not delivered');
    res.destroy();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
