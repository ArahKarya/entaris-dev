// The decision `move:<invoice number>=<amount>` of e11-overpayment-to-deposit (step 12 number 27): the rest of an
// old overpayment goes to an open Invoice of the same party. The amount is part of the decision, so the approval
// hash holds it: what is open on the Invoice at the apply never decides how much moves. An Invoice that no longer
// takes the approved amount leaves the row alone.

import Decimal from 'decimal.js';
import type { ApprovedRow } from './repairApproval';
import type { Tx } from './repairPlan';

export const MOVE = 'move:';
const AMOUNT_SEPARATOR = '=';
const AMOUNT = /^\d+(\.\d{1,2})?$/;

export interface MoveTarget {
  invoiceId: string;
  invoiceNumber: string;
  invoiceType: 'SalesInvoice' | 'PurchaseInvoice';
  amount: Decimal;
}

export const isMove = ({ decision }: Pick<ApprovedRow, 'decision'>): boolean => decision.startsWith(MOVE);

const nameOf = ({ row, decision }: ApprovedRow): string => `${row.key} (${row.detail.document}) "${decision}"`;
const isCustomer = ({ row }: ApprovedRow): boolean => row.detail.payment_type === 'Receive';

/** `amount` is null when the decision does not say one. */
function parseMove({ decision }: ApprovedRow): { invoiceNumber: string; amount: Decimal | null } {
  const text = decision.slice(MOVE.length);
  const at = text.lastIndexOf(AMOUNT_SEPARATOR);
  const amount = at < 0 ? '' : text.slice(at + 1).trim();
  return { invoiceNumber: (at < 0 ? text : text.slice(0, at)).trim(), amount: AMOUNT.test(amount) ? new Decimal(amount) : null };
}

function findInvoice(tx: Tx, item: ApprovedRow) {
  const query = { where: { invoiceNumber: parseMove(item).invoiceNumber }, select: { id: true, partyId: true, status: true, outstanding: true } };
  return isCustomer(item) ? tx.salesInvoice.findUnique(query) : tx.purchaseInvoice.findUnique(query);
}

/** The Invoices the moves among `items` name, for their locks; one that does not exist is left out. */
export async function moveInvoices(tx: Tx, items: readonly ApprovedRow[]): Promise<Pick<MoveTarget, 'invoiceId' | 'invoiceType'>[]> {
  const found: Pick<MoveTarget, 'invoiceId' | 'invoiceType'>[] = [];
  for (const item of items.filter(isMove)) {
    const invoice = await findInvoice(tx, item);
    if (invoice) found.push({ invoiceId: invoice.id, invoiceType: isCustomer(item) ? 'SalesInvoice' : 'PurchaseInvoice' });
  }
  return found;
}

type Checked = { target: MoveTarget } | { refusal: string };

/** `taken`: what moves before this one put on the same Invoice, not yet written. */
async function checkMove(tx: Tx, item: ApprovedRow, partyId: string, taken: (invoiceId: string) => Decimal): Promise<Checked> {
  const { invoiceNumber, amount } = parseMove(item);
  const invoice = await findInvoice(tx, item);
  if (!invoice) return { refusal: 'there is no such invoice' };
  if (invoice.partyId !== partyId) return { refusal: 'the invoice is of another party' };
  const open = ['Submitted', 'PartiallyPaid', 'Overdue'].includes(invoice.status) ? new Decimal(invoice.outstanding.toString()).minus(taken(invoice.id)) : new Decimal(0);
  if (open.lte(0)) return { refusal: 'the invoice has nothing open' };
  const rest = new Decimal(item.row.amount?.toString() ?? 0);
  const most = Decimal.min(open, rest).toFixed(2);
  if (!amount?.gt(0)) return { refusal: `say how much, at most ${most}: ${MOVE}${invoiceNumber}${AMOUNT_SEPARATOR}${most}` };
  if (amount.gt(rest)) return { refusal: `the payment has only ${rest.toFixed(2)} to move` };
  if (amount.gt(open)) return { refusal: `the invoice has only ${open.toFixed(2)} open` };
  return { target: { invoiceId: invoice.id, invoiceNumber, invoiceType: isCustomer(item) ? 'SalesInvoice' : 'PurchaseInvoice', amount } };
}

/** Every move among `items` in the order the apply writes them; those that name one Invoice share what is open on it. */
async function checkMoves(tx: Tx, items: readonly ApprovedRow[], partyOf: (item: ApprovedRow) => string): Promise<Map<ApprovedRow, Checked>> {
  const checked = new Map<ApprovedRow, Checked>();
  const taken = (invoiceId: string): Decimal => [...checked.values()]
    .reduce((sum, c) => ('target' in c && c.target.invoiceId === invoiceId ? sum.plus(c.target.amount) : sum), new Decimal(0));
  for (const item of items.filter(isMove)) checked.set(item, await checkMove(tx, item, partyOf(item), taken));
  return checked;
}

/** The targets of the moves among `items`; throws, naming the row, on one that cannot be written as it stands. */
export async function moveTargets(tx: Tx, items: readonly ApprovedRow[], partyOf: (item: ApprovedRow) => string): Promise<Map<ApprovedRow, MoveTarget>> {
  return new Map([...(await checkMoves(tx, items, partyOf))].map(([item, checked]) => {
    if ('refusal' in checked) throw new Error(`${nameOf(item)}: ${checked.refusal}`);
    return [item, checked.target];
  }));
}

/** Keys of the moves whose Invoice no longer takes the approved amount. */
export async function staleMoves(tx: Tx, items: readonly ApprovedRow[], partyOf: (item: ApprovedRow) => string): Promise<Set<string>> {
  return new Set([...(await checkMoves(tx, items, partyOf))].flatMap(([item, checked]) => ('refusal' in checked ? [item.row.key] : [])));
}
