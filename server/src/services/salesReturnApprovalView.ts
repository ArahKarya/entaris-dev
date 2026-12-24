/**
 * What the approval screen shows of a queued sales return. The payload holds only ids and quantities;
 * goods and Customer come from the invoice, the figures from the plan POST /sales-returns/preview and
 * the posting use (services/salesReturnPlan.ts), so the approver sees what approving would post now.
 */
import type { ApprovalRequest, Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { CreateSalesReturnSchema } from '../utils/schemas';
import { planSalesReturnInTx, salesReturnPreviewBody } from './salesReturnPlan';

export interface SalesReturnApprovalView {
  invoiceNumber: string;
  customerName: string;
  reason: string | null;
  /** `total`: 2-dp value of the line, null without `values`. */
  lines: { itemName: string; quantity: number; unit: string; restock: boolean; total: string | null }[];
  /** null once the request is decided (the return itself has the posted figures) or when `problem` is set. */
  values: ReturnType<typeof salesReturnPreviewBody> | null;
  /** Why approving would be refused now. */
  problem: string | null;
}

const OPEN_STATUSES: readonly string[] = ['Pending', 'NeedsRevision'];

type Tx = Prisma.TransactionClient;
type Body = Parameters<typeof planSalesReturnInTx>[1];

async function planNow(db: Tx, body: Body): Promise<Pick<SalesReturnApprovalView, 'values' | 'problem'>> {
  try {
    return { values: salesReturnPreviewBody(await planSalesReturnInTx(db, body, { lock: false })), problem: null };
  } catch (error) {
    if (error instanceof BusinessError) return { values: null, problem: error.message };
    throw error;
  }
}

/** null for another document type, or a payload or invoice that can no longer be read. */
export async function salesReturnApprovalView(db: Tx, request: Pick<ApprovalRequest, 'documentType' | 'status' | 'payload'>): Promise<SalesReturnApprovalView | null> {
  if (request.documentType !== 'SalesReturn') return null;
  const parsed = CreateSalesReturnSchema.safeParse(request.payload);
  if (!parsed.success) return null;
  const body = parsed.data;
  const invoice = await db.salesInvoice.findUnique({
    where: { id: body.salesInvoiceId },
    select: { invoiceNumber: true, customer: { select: { name: true } }, items: { select: { id: true, itemName: true, unit: true, inventoryItemId: true } } },
  });
  if (!invoice) return null;
  const { values, problem } = OPEN_STATUSES.includes(request.status) ? await planNow(db, body) : { values: null, problem: null };
  const source = new Map(invoice.items.map((i) => [i.id, i]));
  return {
    invoiceNumber: invoice.invoiceNumber,
    customerName: invoice.customer.name,
    reason: body.reason ?? null,
    lines: body.items.map((line, i) => {
      const item = source.get(line.salesInvoiceItemId);
      return {
        itemName: item?.itemName ?? '—', quantity: line.quantity, unit: item?.unit ?? '',
        restock: line.restock !== false && !!item?.inventoryItemId, total: values?.lines[i]?.total ?? null,
      };
    }),
    values,
    problem,
  };
}
