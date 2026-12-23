// Reimbursement payable check for /api/health-check (E8-R9, plan step 10 PR-10.P2): the ledger balance
// against the approved, unpaid reimbursements and the overspend of settlements. Detection only: a
// journal written on the account by hand is corrected by the accountant, what a role move left behind is
// swept (POST /api/system-accounts/:role/sweep).
import { prisma } from '../../lib/prisma';
import { businessToday } from '../../utils/businessDate';
import { findReimbursePayableDiffs } from '../../services/paymentRequest/reimbursePayableCheck';
import type { CheckResult } from './checks';

export const REIMBURSE_PAYABLE_VS_GL_CHECK = 'Reimbursement Payable vs GL';

export async function checkReimbursePayableVsGl(now: Date = new Date()): Promise<CheckResult> {
  const rows = await findReimbursePayableDiffs(prisma, { asOf: businessToday(now) });
  return {
    name: REIMBURSE_PAYABLE_VS_GL_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: rows.length > 0
      ? `${rows.length} akun: saldo hutang reimburse di Buku Besar berbeda dengan pengajuan yang belum dibayar`
      : 'Saldo hutang reimburse di Buku Besar sama dengan pengajuan yang belum dibayar',
    count: rows.length,
    details: rows.map((r) => ({
      account_number: r.accountNumber,
      account_name: r.name,
      gl: r.gl.toNumber(),
      register: r.register.toNumber(),
      difference: r.difference.toNumber(),
      // A code the client translates (auth:healthCheck.note).
      note: r.note ?? null,
    })),
    fixable: false,
  };
}
