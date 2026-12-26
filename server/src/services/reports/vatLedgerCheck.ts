// The tax report's PPN beside what the PPN accounts hold for the same days (GET /api/tax/report,
// glCheck). A comparison only: the report figures come from the invoices and stay as they are. The
// input side is expected to differ until purchase PPN gets its own account (it is booked into cost or
// stock), the output side by what sales returns and manual journals book there.
import { Prisma } from '@prisma/client';
import { accountMovements, type Movement } from '../ledger/ledgerQueries';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'account' | 'systemAccountMapping'>;
type Decimal = Prisma.Decimal;

export interface VatSideCheck {
  /** The mapped PPN accounts of this side; empty while none is mapped. */
  accounts: Array<{ accountNumber: string; name: string }>;
  report: number;
  gl: number;
  /** report - gl */
  difference: number;
}

export interface VatLedgerCheck {
  output: VatSideCheck;
  input: VatSideCheck;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ZERO = new Prisma.Decimal(0);

/** Null when the range is not two calendar days in order (the report itself accepts more). */
export async function vatLedgerCheck(
  db: Db, range: { start: string; end: string }, report: { output: number; input: number },
): Promise<VatLedgerCheck | null> {
  if (!DAY.test(range.start) || !DAY.test(range.end) || range.start > range.end) return null;
  const mapped = await db.systemAccountMapping.findMany({
    where: { role: { in: ['TAX_OUTPUT', 'TAX_INPUT'] } },
    select: { role: true, accountId: true, account: { select: { accountNumber: true, name: true } } },
    orderBy: { sortOrder: 'asc' },
  });
  // Opening balances and the year-end close are not PPN of the period.
  const moves = await accountMovements(db, range, {
    accountIds: mapped.map((m) => m.accountId), excludeSourceTypes: ['OPENING', 'FY_CLOSE'],
  });
  const side = (role: 'TAX_OUTPUT' | 'TAX_INPUT', figure: number, amount: (m: Movement) => Decimal): VatSideCheck => {
    const rows = mapped.filter((m) => m.role === role);
    const gl = rows.reduce((sum, m) => {
      const move = moves.get(m.accountId);
      return move ? sum.add(amount(move)) : sum;
    }, ZERO);
    return {
      accounts: rows.map((m) => m.account),
      report: figure,
      gl: gl.toDecimalPlaces(2).toNumber(),
      difference: new Prisma.Decimal(figure).sub(gl).toDecimalPlaces(2).toNumber(),
    };
  };
  return {
    output: side('TAX_OUTPUT', report.output, (m) => m.credit.sub(m.debit)),
    input: side('TAX_INPUT', report.input, (m) => m.debit.sub(m.credit)),
  };
}
