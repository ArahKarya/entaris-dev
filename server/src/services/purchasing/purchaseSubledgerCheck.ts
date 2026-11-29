// Purchase-side balances per Supplier (PR-7.9e, plan step 7 owner decision #20): the general ledger
// against the subledger the purchase documents keep, as services/ledger/arSubledgerCheck.ts does
// for receivables, payables and customer deposits (same ledger CTE, same join and tolerance).
//
// - Hutang Belum Ditagih (ACCRUED_PAYABLE, 2.2.3): ledger credit - debit per party against what the
//   Submitted STTs that are not customer-owned still accrue, line by line (plan §2.4):
//   A − Σ accrual_reversed of the active invoice lines − accrual_returned, with A = round(Q x c, 2),
//   and A = 0 for a legacy backfill STT (it never accrued 2.2.3; its old invoice journal debited
//   inventory and credited AP, migration 20261130500000_purchase_partial_billing).
// - Uang Muka Pembelian (VENDOR_DEPOSIT, 1.3): ledger debit - credit per party against what is left
//   of its Submitted VendorDeposit payments (amount − active applications − refunded), and the
//   cached party.deposit_balance against the same amount.
//
// Detection only, for the health check (routes/health/purchaseChecks.ts). Today's balances, no year
// scope: the year-close gate for these two is deferred (plan §9).
import { Prisma } from '@prisma/client';
import { partyLedgerSql, subledgerDiffs, SUBLEDGER_TOLERANCE, type PartySubledgerDiff } from '../ledger/arSubledgerCheck';
import { loadFormerRoleMoves, roleAccountIds } from '../ledger/partyRules';

type Tx = Prisma.TransactionClient;

export interface PurchaseSubledgerScope {
  /** Only these parties; the bucket without a party is left out. */
  partyIds?: readonly string[];
}

/**
 * Accounts of ACCRUED_PAYABLE: the current mapping plus the accounts the role moved away from, so a
 * document voided after a remap still lands on its party. A former account that holds another role
 * today is left out: its rows belong to that role now.
 */
export async function accruedPayableAccountIds(tx: Tx): Promise<string[]> {
  const [mappings, moves] = await Promise.all([
    tx.systemAccountMapping.findMany({ select: { role: true, accountId: true } }),
    loadFormerRoleMoves(tx),
  ]);
  const current = mappings.filter((m) => m.role === 'ACCRUED_PAYABLE').map((m) => m.accountId);
  const otherRole = new Set(mappings.filter((m) => m.role !== 'ACCRUED_PAYABLE').map((m) => m.accountId));
  const former = moves
    .filter((m) => m.role === 'ACCRUED_PAYABLE' && !otherRole.has(m.accountId))
    .map((m) => m.accountId);
  return [...new Set([...current, ...former])];
}

/**
 * What the STTs of each party still accrue on ACCRUED_PAYABLE (see the header). The STT and invoice
 * tables come from loose SQL, which runs after migrate deploy; the health check only runs on a
 * migrated database.
 */
const receiptAccrualSql = Prisma.sql`
  SELECT gr.party_id,
         SUM(CASE WHEN gr.is_legacy_backfill THEN 0 ELSE ROUND(gri.quantity * gri.locked_unit_cost, 2) END
             - COALESCE(rev.reversed, 0) - gri.accrual_returned) AS amount
    FROM goods_receipt_items gri
    JOIN goods_receipts gr ON gr.id = gri.goods_receipt_id
    LEFT JOIN (
      SELECT pii.goods_receipt_item_id, SUM(COALESCE(pii.accrual_reversed, 0)) AS reversed
        FROM purchase_invoice_items pii
        JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
       WHERE pi.status <> 'Cancelled' AND pii.goods_receipt_item_id IS NOT NULL
       GROUP BY pii.goods_receipt_item_id
    ) rev ON rev.goods_receipt_item_id = gri.id
   WHERE gr.status = 'Submitted' AND gr.is_customer_owned = false
   GROUP BY gr.party_id`;

/**
 * Hutang Belum Ditagih per party: ledger credit - debit on the ACCRUED_PAYABLE accounts against the
 * accrual its STTs still carry. An STT cancelled the old way (original journal Cancelled beside a
 * -CXL journal) leaves a difference here too; the close check legacy-stt-cancel lists those.
 * [] while the role is not mapped. Largest difference first.
 */
export async function findAccruedPayableDiffs(tx: Tx, scope: PurchaseSubledgerScope = {}): Promise<PartySubledgerDiff[]> {
  const accountIds = await accruedPayableAccountIds(tx);
  if (accountIds.length === 0 || scope.partyIds?.length === 0) return [];
  const gl = partyLedgerSql(accountIds, Prisma.sql`ale.credit - ale.debit`, scope);
  return subledgerDiffs(tx, gl, receiptAccrualSql, scope, null);
}

/** What is left of each party's Submitted VendorDeposit payments: amount − active applications − refunded. */
const vendorDepositLeftSql = Prisma.sql`
  SELECT pay.party_id, SUM(pay.amount - pay.refunded_amount - COALESCE(app.applied, 0)) AS amount
    FROM payments pay
    LEFT JOIN (
      SELECT deposit_payment_id, SUM(applied_amount) AS applied
        FROM vendor_deposit_applications
       WHERE is_cancelled = false
       GROUP BY deposit_payment_id
    ) app ON app.deposit_payment_id = pay.id
   WHERE pay.payment_type = 'VendorDeposit' AND pay.status = 'Submitted'
   GROUP BY pay.party_id`;

/**
 * Uang Muka Pembelian per party: ledger debit - credit on the VENDOR_DEPOSIT accounts (current and
 * former) against what is left of its deposits. A Supplier credit from a purchase return has no
 * journal of its own (services/vendorCredit.ts): the return journal debits VENDOR_DEPOSIT with the
 * Supplier's party, so it matches here as well. No manual adjustment: manual journals to a deposit
 * account are refused (manualJournalRule), so an old one shows up as a difference. [] while the
 * account is not mapped. Largest difference first.
 */
export async function findVendorDepositDiffs(tx: Tx, scope: PurchaseSubledgerScope = {}): Promise<PartySubledgerDiff[]> {
  const accountIds = await roleAccountIds(tx, 'VENDOR_DEPOSIT', { includeFormer: true });
  if (accountIds.length === 0 || scope.partyIds?.length === 0) return [];
  const gl = partyLedgerSql(accountIds, Prisma.sql`ale.debit - ale.credit`, scope);
  return subledgerDiffs(tx, gl, vendorDepositLeftSql, scope, null);
}

export interface DepositCounterDiff {
  partyId: string;
  partyName: string;
  partyType: string;
  /** parties.deposit_balance. */
  stored: Prisma.Decimal;
  /** What is left of the party's deposits. */
  expected: Prisma.Decimal;
  /** stored - expected. */
  difference: Prisma.Decimal;
}

/**
 * The cached Supplier deposit balance (parties.deposit_balance, what the invoice form offers under
 * "Gunakan Uang Muka") against what is left of the party's deposits. Every party is read: a Customer
 * keeps 0 here (its deposits sit in customer_deposit_balance). Largest difference first.
 */
export async function findVendorDepositCounterDiffs(tx: Tx, scope: PurchaseSubledgerScope = {}): Promise<DepositCounterDiff[]> {
  if (scope.partyIds?.length === 0) return [];
  const only = scope.partyIds ? Prisma.sql`AND p.id IN (${Prisma.join(scope.partyIds)})` : Prisma.empty;
  const rows = await tx.$queryRaw<{ party_id: string; party_name: string; party_type: string; stored: string; expected: string }[]>`
    SELECT p.id AS party_id, p.name AS party_name, p."partyType"::text AS party_type,
           p.deposit_balance::text AS stored, COALESCE(s.amount, 0)::text AS expected
      FROM parties p
      LEFT JOIN (${vendorDepositLeftSql}) s ON s.party_id = p.id
     WHERE ABS(p.deposit_balance - COALESCE(s.amount, 0)) > ${SUBLEDGER_TOLERANCE}::numeric ${only}
     ORDER BY ABS(p.deposit_balance - COALESCE(s.amount, 0)) DESC, p.name
  `;
  return rows.map((r) => {
    const stored = new Prisma.Decimal(r.stored);
    const expected = new Prisma.Decimal(r.expected);
    return {
      partyId: r.party_id,
      partyName: r.party_name,
      partyType: r.party_type,
      stored,
      expected,
      difference: stored.minus(expected),
    };
  });
}
