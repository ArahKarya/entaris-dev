// Employee advance check for /api/health-check (E8-R11, plan step 10 PR-10.E2a): the ledger balance of the
// employee advance account against the advances per employee today. Detection only: a balance nobody
// is named for is registered as an opening balance (POST /api/payment-requests/advances/openings), what
// a role move left behind is swept (POST /api/system-accounts/:role/sweep).
import { prisma } from '../../lib/prisma';
import { businessToday } from '../../utils/businessDate';
import { findEmployeeAdvanceDiffs } from '../../services/employeeAdvanceCheck';
import type { CheckResult } from './checks';

export const EMPLOYEE_ADVANCES_VS_GL_CHECK = 'Employee Advances vs GL';

export async function checkEmployeeAdvancesVsGl(now: Date = new Date()): Promise<CheckResult> {
  const rows = await findEmployeeAdvanceDiffs(prisma, { asOf: businessToday(now) });
  return {
    name: EMPLOYEE_ADVANCES_VS_GL_CHECK,
    status: rows.length > 0 ? 'warning' : 'ok',
    message: rows.length > 0
      ? `${rows.length} akun: saldo uang muka karyawan di Buku Besar berbeda dengan rincian per karyawan`
      : 'Saldo uang muka karyawan di Buku Besar sama dengan rincian per karyawan',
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
