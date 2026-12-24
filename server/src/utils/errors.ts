import { Response } from 'express';
import { logger } from '../lib/logger';

export class BusinessError extends Error {
  /** Stable machine-readable code for clients; the message may be translated. */
  readonly code?: string;
  /**
   * HTTP status handleRouteError answers with: 400 by default, 403 for a right the acting user
   * lacks that only the service can judge, 404 for a thing that does not exist, 409 for a retryable conflict.
   */
  readonly status: 400 | 403 | 404 | 409;
  constructor(message: string, code?: string, status: 400 | 403 | 404 | 409 = 400) {
    super(message);
    this.name = 'BusinessError';
    this.code = code;
    this.status = status;
  }
}

/**
 * True for a Postgres check_violation (SQLSTATE 23514) raised by the deferred ledger balance
 * triggers: they say "unbalanced" or "fiscal year split". Prisma's driver adapter keeps the SQLSTATE
 * on the error itself, on `meta` or on `cause`, depending on where the failure surfaced (COMMIT
 * included), so all three are read. Ordinary CHECK constraint failures also carry 23514 and are
 * excluded by the message.
 */
export function isLedgerUnbalanced(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { code?: unknown; message?: unknown }; cause?: { code?: unknown; message?: unknown }; message?: unknown } | null | undefined;
  if (!e) return false;
  const hasState = [e.code, e.meta?.code, e.cause?.code].includes('23514');
  if (!hasState) return false;
  const text = [e.message, e.meta?.message, e.cause?.message].filter((m): m is string => typeof m === 'string').join(' ');
  return /unbalanced|fiscal year split/i.test(text);
}

/** Error code (409): another posting held the stock rows too long or deadlocked with this one; retry. */
export const STOCK_BUSY = 'STOCK_BUSY';
export const STOCK_BUSY_MESSAGE = 'Stok barang ini sedang diproses transaksi lain. Coba lagi beberapa saat lagi.';

/**
 * True for a Postgres deadlock_detected (40P01). Until every stock writer follows the lock order
 * in services/inventory/stockLocks.ts, a writer that still takes item rows and the 'SM' number
 * lock in another order can deadlock with one that follows it; Postgres aborts one of them, and
 * retrying is safe. The SQLSTATE sits on meta.driverAdapterError for a raw query and on the error,
 * meta or cause otherwise, so all are read.
 */
export function isDeadlock(error: unknown): boolean {
  return hasSqlState(error, '40P01');
}

/** True when the error carries this SQLSTATE (or Prisma code) in any of the places listed at isDeadlock. */
export function hasSqlState(error: unknown, state: string): boolean {
  type Coded = { code?: unknown; originalCode?: unknown };
  const e = error as (Coded & {
    meta?: Coded & { driverAdapterError?: { cause?: Coded } };
    cause?: Coded & { cause?: Coded };
  }) | null | undefined;
  if (!e) return false;
  return [e, e.meta, e.meta?.driverAdapterError?.cause, e.cause, e.cause?.cause].some((c) => c?.code === state || c?.originalCode === state);
}

/** Error code (400): a sales document whose header discount exceeds its subtotal or whose total is negative (E4-R12). */
export const SALES_DOC_TOTAL_NEGATIVE = 'SALES_DOC_TOTAL_NEGATIVE';
export const SALES_DOC_TOTAL_NEGATIVE_MESSAGE = 'Total dokumen penjualan tidak boleh negatif. Batalkan dokumen ini atau perbaiki totalnya lewat dokumen baru.';

/**
 * True for a Postgres check_violation (23514) of the `<table>_grand_total_nonneg_check` constraints
 * (migration 20261202000000_sales_doc_total_check). They are NOT VALID, so an older negative
 * document that is not Cancelled is refused on any UPDATE (an edit, a payment) but can still be
 * cancelled. The SQLSTATE and the constraint name sit on the error, meta, meta.driverAdapterError
 * or cause, depending on where it surfaced, so all are read.
 */
export function isSalesDocTotalViolation(error: unknown): boolean {
  const e = error as {
    code?: unknown; message?: unknown;
    meta?: { code?: unknown; message?: unknown; driverAdapterError?: { cause?: { code?: unknown; message?: unknown; constraint?: unknown } } };
    cause?: { code?: unknown; message?: unknown; constraint?: unknown };
  } | null | undefined;
  if (!e) return false;
  const adapter = e.meta?.driverAdapterError?.cause;
  if (![e.code, e.meta?.code, adapter?.code, e.cause?.code].includes('23514')) return false;
  const text = [e.message, e.meta?.message, adapter?.message, adapter?.constraint, e.cause?.message, e.cause?.constraint]
    .filter((m): m is string => typeof m === 'string').join(' ');
  return /_grand_total_nonneg_check/.test(text);
}

/**
 * Standardized error handler for route catch blocks.
 * Handles BusinessError, Prisma errors, and transaction timeouts consistently.
 */
export function handleRouteError(res: Response, error: any, context: string, fallbackMsg: string) {
  if (error instanceof BusinessError) {
    return res.status(error.status).json(error.code ? { error: error.message, code: error.code } : { error: error.message });
  }
  if (isLedgerUnbalanced(error)) {
    logger.error({ error }, `Ledger balance trigger rejected the transaction: ${context}`);
    return res.status(409).json({ error: 'Jurnal tidak seimbang di buku besar; transaksi dibatalkan.', code: 'LEDGER_UNBALANCED' });
  }
  if (isSalesDocTotalViolation(error)) {
    return res.status(400).json({ error: SALES_DOC_TOTAL_NEGATIVE_MESSAGE, code: SALES_DOC_TOTAL_NEGATIVE });
  }
  if (isDeadlock(error)) {
    logger.warn({ error }, `Deadlock, transaction aborted: ${context}`);
    return res.status(409).json({ error: STOCK_BUSY_MESSAGE, code: STOCK_BUSY });
  }
  if (error?.code === 'P2025') {
    return res.status(400).json({ error: 'Data terkait tidak ditemukan. Periksa referensi yang dipilih.' });
  }
  if (error?.code === 'P2002') {
    return res.status(400).json({ error: 'Data duplikat terdeteksi. Silakan coba lagi.' });
  }
  if (error?.code === 'P2003') {
    return res.status(400).json({ error: 'Referensi data tidak valid. Periksa data yang dipilih.' });
  }
  if (error?.message?.includes('Transaction already closed') || error?.message?.includes('Unable to start')) {
    logger.error({ error }, `Transaction timeout: ${context}`);
    return res.status(503).json({ error: 'Server sibuk, silakan coba lagi dalam beberapa detik.' });
  }
  logger.error({ error, stack: error?.stack, code: error?.code }, context);
  return res.status(500).json({ error: fallbackMsg });
}
