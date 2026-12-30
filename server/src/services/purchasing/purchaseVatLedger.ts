// Credited purchase VAT (rule 2) against PPN Masukan in the ledger, per Invoice (with its revisions) and per return.
// Read by the close checks (services/step12Checks/purchaseVatChecks.ts) and the purchase audit.
import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { loadFormerRoleMoves } from '../ledger/partyRules';

type Tx = Prisma.TransactionClient;

export interface PurchaseVatDiff {
  id: string;
  kind: 'PurchaseInvoice' | 'PurchaseReturn';
  document: string;
  date: Date;
  supplier: string;
  /** What the lines say, positive on an Invoice and negative on a return. */
  credited: Decimal;
  /** Debit less credit of its journals on PPN Masukan. */
  posted: Decimal;
}

interface Row extends Omit<PurchaseVatDiff, 'credited' | 'posted'> { credited: Prisma.Decimal; posted: Prisma.Decimal }

/** The accounts PPN Masukan is or was mapped to: a remap does not move the journals of old documents. */
async function inputVatAccountIds(tx: Tx): Promise<string[]> {
  const [mapped, moves] = await Promise.all([
    tx.systemAccountMapping.findMany({ where: { role: 'TAX_INPUT' }, select: { accountId: true } }),
    loadFormerRoleMoves(tx),
  ]);
  return [...new Set([...mapped.map((m) => m.accountId), ...moves.filter((m) => m.role === 'TAX_INPUT').map((m) => m.accountId)])];
}

export async function findPurchaseVatDiffs(tx: Tx, range: { gte?: Date; lt?: Date } = {}): Promise<PurchaseVatDiff[]> {
  const accountIds = await inputVatAccountIds(tx);
  // Without an account nothing can have been posted: every document with credited VAT then shows.
  const onInputVat = accountIds.length > 0 ? Prisma.sql`ji.account_id IN (${Prisma.join(accountIds)})` : Prisma.sql`FALSE`;
  const inRange = (date: Prisma.Sql) => Prisma.sql`
    ${range.gte ? Prisma.sql`AND ${date} >= ${range.gte}` : Prisma.empty} ${range.lt ? Prisma.sql`AND ${date} < ${range.lt}` : Prisma.empty}`;
  const rows = await tx.$queryRaw<Row[]>`
    WITH vat_journals AS (
      SELECT regexp_replace(substr(je.entry_number, 4), '-REV-[0-9]+$', '') AS document, SUM(ji.debit - ji.credit) AS posted
        FROM journal_entry_accounts ji JOIN journal_entries je ON je.id = ji.journal_entry_id
       WHERE ${onInputVat} AND je.status::text = 'Submitted' AND je.entry_number LIKE 'JV-%'
       GROUP BY 1
    ), documents AS (
      SELECT pi.id, 'PurchaseInvoice' AS kind, pi.invoice_number AS document, pi.date, pi.party_id,
             (SELECT COALESCE(SUM(pii.vat_credited), 0) FROM purchase_invoice_items pii WHERE pii.purchase_invoice_id = pi.id) AS credited
        FROM purchase_invoices pi WHERE pi.status::text NOT IN ('Draft', 'Cancelled') ${inRange(Prisma.sql`pi.date`)}
      UNION ALL
      SELECT pr.id, 'PurchaseReturn', pr.return_number, pr.date, pr.party_id, -pr.vat_credited
        FROM purchase_returns pr WHERE pr.status::text = 'Submitted' ${inRange(Prisma.sql`pr.date`)}
    )
    SELECT d.id, d.kind, d.document, d.date, p.name AS supplier, d.credited, COALESCE(v.posted, 0) AS posted
      FROM documents d JOIN parties p ON p.id = d.party_id LEFT JOIN vat_journals v ON v.document = d.document
     WHERE d.credited <> COALESCE(v.posted, 0)
     ORDER BY d.date, d.document`;
  return rows.map((r) => ({ ...r, credited: new Decimal(r.credited.toString()), posted: new Decimal(r.posted.toString()) }));
}
