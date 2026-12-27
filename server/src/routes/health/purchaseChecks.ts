// Purchase checks for /api/health-check (PR-7.9e, plan step 7 owner decision #20): Hutang Belum
// Ditagih and Uang Muka Pembelian per Supplier against the documents that carry them
// (services/purchasing/purchaseSubledgerCheck.ts). Both are warnings only and do not hold the year
// close yet (plan §9): an STT cancelled the old way leaves an old 2.2.3 difference, which the close
// check legacy-stt-cancel already lists. Detection only, no fix.
import { prisma } from '../../lib/prisma';
import {
  findAccruedPayableDiffs,
  findVendorDepositCounterDiffs,
  findVendorDepositDiffs,
  type DepositCounterDiff,
} from '../../services/purchasing/purchaseSubledgerCheck';
import type { PartySubledgerDiff } from '../../services/ledger/arSubledgerCheck';
import { detailRows, rowsOrAmbiguous } from './arChecks';
import type { CheckResult } from './checks';

const DETAIL_LIMIT = 20;
const NO_SUPPLIER = '(tanpa Supplier)';

export const ACCRUED_PAYABLE_CHECK = 'Accrued Payable vs Receipts';
export const VENDOR_DEPOSIT_CHECK = 'Vendor Deposit vs Subledger';

export async function checkAccruedPayableVsReceipts(scope: { partyIds?: readonly string[] } = {}): Promise<CheckResult> {
  const rows = await rowsOrAmbiguous(ACCRUED_PAYABLE_CHECK, () => findAccruedPayableDiffs(prisma, scope));
  if (!Array.isArray(rows)) return rows;
  return {
    name: ACCRUED_PAYABLE_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: rows.length > 0
      ? `${rows.length} Supplier: saldo Hutang Belum Ditagih di Buku Besar berbeda dengan STT yang belum ditagih`
      : 'Saldo Hutang Belum Ditagih di Buku Besar sama dengan STT yang belum ditagih per Supplier',
    count: rows.length,
    details: detailRows(rows, NO_SUPPLIER),
    fixable: false,
  };
}

interface VendorDepositRow {
  party_name: string;
  party_type: string | null;
  gl: number | null;
  deposit_balance: number | null;
  subledger: number;
  gl_difference: number;
  counter_difference: number;
}

/** One row per party off on either side: the ledger (gl) or the cached deposit balance. */
function vendorDepositRows(gl: readonly PartySubledgerDiff[], counter: readonly DepositCounterDiff[]): VendorDepositRow[] {
  const byParty = new Map<string, VendorDepositRow>();
  for (const r of gl) {
    byParty.set(r.partyId ?? '', {
      party_name: r.partyName ?? NO_SUPPLIER,
      party_type: r.partyType,
      gl: r.gl.toNumber(),
      deposit_balance: null,
      subledger: r.subledger.toNumber(),
      gl_difference: r.difference.toNumber(),
      counter_difference: 0,
    });
  }
  for (const r of counter) {
    const known = byParty.get(r.partyId);
    byParty.set(r.partyId, {
      party_name: r.partyName,
      party_type: r.partyType,
      gl: known?.gl ?? null,
      deposit_balance: r.stored.toNumber(),
      subledger: r.expected.toNumber(),
      gl_difference: known?.gl_difference ?? 0,
      counter_difference: r.difference.toNumber(),
    });
  }
  const size = (row: VendorDepositRow) => Math.max(Math.abs(row.gl_difference), Math.abs(row.counter_difference));
  return [...byParty.values()].sort((a, b) => size(b) - size(a));
}

/**
 * Uang Muka Pembelian per Supplier: the ledger and the cached party.deposit_balance, each against
 * what is left of the party's deposits. `gl` is null on a row only the cached balance is off on
 * (and `deposit_balance` null on a row only the ledger is off on).
 */
export async function checkVendorDepositVsPayments(scope: { partyIds?: readonly string[] } = {}): Promise<CheckResult> {
  const gl = await rowsOrAmbiguous(VENDOR_DEPOSIT_CHECK, () => findVendorDepositDiffs(prisma, scope));
  if (!Array.isArray(gl)) return gl;
  const rows = vendorDepositRows(gl, await findVendorDepositCounterDiffs(prisma, scope));
  return {
    name: VENDOR_DEPOSIT_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: rows.length > 0
      ? `${rows.length} Supplier: saldo Uang Muka Pembelian di Buku Besar atau saldo uang muka tersimpan berbeda dengan sisa uang muka`
      : 'Saldo Uang Muka Pembelian di Buku Besar dan saldo uang muka tersimpan sama dengan sisa uang muka per Supplier',
    count: rows.length,
    details: rows.slice(0, DETAIL_LIMIT),
    fixable: false,
  };
}
