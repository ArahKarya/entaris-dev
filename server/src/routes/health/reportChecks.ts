// Reports-agree checks for /api/health-check (PR-9.X1, PRD successMetrics #5): the balance sheet,
// profit and loss, cash flow and aging as of today tell one story (services/reports/reportsAgree.ts).
// The three checks read in one repeatable-read snapshot (checkReports), so a journal posted meanwhile
// cannot make two reports differ. Detection only: a difference is corrected by the accountant with a
// document or a journal.
import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { businessToday } from '../../utils/businessDate';
import { inAgingSnapshot } from '../../services/reports/agingViews';
import { compareAgingToGl, compareReports, findStoredOutstandingDiffs } from '../../services/reports/reportsAgree';
import type { Day } from '../../services/ledger/ledgerQueries';
import type { AgingScope } from '../../services/reports/agingAsOf';
import { rowsOrAmbiguous } from './arChecks';
import type { CheckResult } from './checks';

type Tx = Prisma.TransactionClient;

const DETAIL_LIMIT = 20;

export const REPORTS_AGREE_CHECK = 'Reports Agree';
export const AGING_VS_GL_CHECK = 'Aging vs GL';
export const AGING_STORED_OUTSTANDING_CHECK = 'Aging vs Stored Outstanding';

/** `side` values; the client translates them (auth:healthCheck.side). */
const SIDE_CODE = { RECEIVABLE: 'receivable', PAYABLE: 'payable' } as const;

/**
 * Balance sheet balances, profit and loss of the current fiscal year = current-year profit, cash flow
 * of the year adds up and closes on the balance-sheet cash. Any difference is an error: two reports
 * built from the same ledger disagree. `comparison` is a code the client translates.
 */
export async function reportsAgreeCheck(tx: Tx, day: Day): Promise<CheckResult> {
  const rows = await compareReports(tx, day);
  const failed = rows.filter((r) => !r.difference.isZero());
  return {
    name: REPORTS_AGREE_CHECK,
    status: failed.length > 0 ? 'error' : 'ok',
    message: failed.length > 0
      ? `${failed.length} perbandingan laporan keuangan tidak cocok (Neraca, Laba Rugi, Arus Kas)`
      : 'Neraca seimbang, Laba Rugi tahun berjalan dan Arus Kas cocok dengan Neraca',
    count: failed.length,
    details: failed.map((r) => ({
      comparison: r.key,
      value: r.value.toNumber(),
      counterpart: r.counterpart.toNumber(),
      difference: r.difference.toNumber(),
    })),
    fixable: false,
  };
}

/**
 * Aging per party against the GL of the receivable and payable accounts: the parties whose
 * documents, opening and manual adjustment do not add up to their GL (the aging's difference row),
 * the row without a party included. A warning: history the documents cannot rebuild (open question
 * #5) lands here by design and is for the accountant to review.
 */
export async function agingVsGlCheck(tx: Tx, day: Day): Promise<CheckResult> {
  const sides = await rowsOrAmbiguous(AGING_VS_GL_CHECK, () => compareAgingToGl(tx, day));
  if (!Array.isArray(sides)) return sides;
  const rows = sides
    .flatMap((s) => s.parties.map((p) => ({ side: s.side, p })))
    .sort((a, b) => b.p.difference.abs().cmp(a.p.difference.abs()));
  return {
    name: AGING_VS_GL_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: rows.length > 0
      ? `${rows.length} mitra: umur piutang atau hutang (Invoice + saldo awal + penyesuaian) berbeda dengan Piutang/Hutang di Buku Besar`
      : 'Umur Piutang dan Hutang per mitra sama dengan Buku Besar',
    count: rows.length,
    details: rows.slice(0, DETAIL_LIMIT).map(({ side, p }) => ({
      side: SIDE_CODE[side],
      party_name: p.name ?? '(tanpa mitra)',
      documents: p.documentsTotal.toNumber(),
      opening: p.opening.toNumber(),
      adjustments: p.adjustments.toNumber(),
      gl: p.gl.toNumber(),
      difference: p.difference.toNumber(),
    })),
    fixable: false,
  };
}

/**
 * The aging's self-check (plan step 9 §2.3): each sales and purchase invoice's outstanding rebuilt
 * from every dated payment, deposit, return and adjustment (as of the last of them, never before
 * `today`) equals the stored one. A difference means a writer changed `outstanding` past those
 * records. `scope` narrows it to some parties (tests).
 */
export async function agingStoredOutstandingCheck(tx: Tx, today: Day, scope: AgingScope = {}): Promise<CheckResult> {
  const diffs = await findStoredOutstandingDiffs(tx, today, scope);
  return {
    name: AGING_STORED_OUTSTANDING_CHECK,
    status: diffs.length > 0 ? 'warning' : 'ok',
    message: diffs.length > 0
      ? `${diffs.length} invoice: sisa tagihan tersimpan berbeda dengan hitungan dari pembayaran, uang muka, retur dan penyesuaian`
      : 'Sisa tagihan tersimpan semua invoice sama dengan hitungan dari pembayaran, uang muka, retur dan penyesuaian',
    count: diffs.length,
    details: diffs.slice(0, DETAIL_LIMIT).map((d) => ({
      side: SIDE_CODE[d.side],
      invoice_number: d.document.number,
      party_name: d.document.partyName,
      stored: d.document.storedOutstanding.toNumber(),
      rebuilt: d.document.outstanding.toNumber(),
      difference: d.difference.toNumber(),
    })),
    fixable: false,
  };
}

/** How long the snapshot may wait for a pool connection (Prisma's default is 2 s). */
export const REPORT_CHECKS_MAX_WAIT_MS = 30_000;

/**
 * The three checks as of today, read in one snapshot (one transaction, also under the test harness).
 * Never rejects: a failure (no connection in time, a query error) is logged and shown as an error on
 * each of the three checks, so it cannot take the other health checks down with it.
 */
export async function checkReports(): Promise<CheckResult[]> {
  try {
    return await inAgingSnapshot(prisma, async (tx) => {
      const today = businessToday();
      return [await reportsAgreeCheck(tx, today), await agingVsGlCheck(tx, today), await agingStoredOutstandingCheck(tx, today)];
    }, { maxWait: REPORT_CHECKS_MAX_WAIT_MS });
  } catch (err) {
    logger.error({ err }, 'Reports-agree health checks failed');
    return [REPORTS_AGREE_CHECK, AGING_VS_GL_CHECK, AGING_STORED_OUTSTANDING_CHECK].map((name): CheckResult => ({
      name, status: 'error', message: 'Pemeriksaan gagal dijalankan; lihat log server', count: 1, details: [], fixable: false,
    }));
  }
}
