// Project guarantee check for /api/health-check (E8-R8, plan step 10 PR-10.J2): the ledger balance of
// each guarantee account against the guarantees standing on it today. Detection only: an unregistered
// balance is registered (POST /api/project-guarantees with registerOnly) or corrected by the accountant,
// what a role move left behind is swept (POST /api/system-accounts/:role/sweep).
import { prisma } from '../../lib/prisma';
import { businessToday } from '../../utils/businessDate';
import { findGuaranteeRegisterDiffs } from '../../services/guarantees/guaranteeRegisterCheck';
import type { CheckResult } from './checks';

export const PROJECT_GUARANTEES_VS_GL_CHECK = 'Project Guarantees vs GL';

export async function checkProjectGuaranteesVsGl(now: Date = new Date()): Promise<CheckResult> {
  const rows = await findGuaranteeRegisterDiffs(prisma, { asOf: businessToday(now) });
  return {
    name: PROJECT_GUARANTEES_VS_GL_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: rows.length > 0
      ? `${rows.length} akun: saldo uang jaminan di Buku Besar berbeda dengan daftar jaminan`
      : 'Saldo uang jaminan di Buku Besar sama dengan daftar jaminan',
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
