/**
 * What the approval screen shows of a queued sales return. The payload holds only ids and quantities;
 * goods and Customer come from the invoice, the figures from the plan POST /sales-returns/preview and
 * the posting use (services/salesReturnPlan.ts), so the approver sees what approving would post now.
 */
import type { ApprovalRequest, Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { CreateSalesReturnSchema } from '../utils/schemas';
import { canDecideApprovals } from './approvalAuthority';
import type { DocumentReader } from './approvalRequestDocument';
import { can } from './permissionService';
import { deliveredFromWarehouse, invoiceReturn, planSalesReturnInTx, salesReturnPreviewBody } from './salesReturnPlan';

/** What of the preview the approval shows; the balances of the invoice stay behind the sales return rights. */
const SHOWN_VALUES = ['grossAmount', 'adjustment', 'subtotal', 'taxAmount', 'pphAmount', 'totalReturn', 'arReduce', 'credit'] as const;
type Preview = ReturnType<typeof salesReturnPreviewBody>;
type ShownValues = Pick<Preview, (typeof SHOWN_VALUES)[number]>;

interface ApprovalViewLine {
  itemName: string;
  quantity: number;
  unit: string;
  restock: boolean;
  /** Where a restocked line goes; null when it is not restocked or no warehouse is known. */
  warehouse: string | null;
  /** The warehouse the goods left, when the request sends them back to another one. */
  deliveredFrom: string | null;
  /** 2-dp value of the line, null without `values`. */
  total: string | null;
}

export interface SalesReturnApprovalView {
  invoiceNumber: string;
  customerName: string;
  reason: string | null;
  lines: ApprovalViewLine[];
  /** null once the request is decided (the return itself has the posted figures), when `problem` is set, or for a reader without rights to them. */
  values: ShownValues | null;
  /** Why approving would be refused now. */
  problem: string | null;
}

const OPEN_STATUSES: readonly string[] = ['Pending', 'NeedsRevision'];

type Tx = Prisma.TransactionClient;
type Body = Parameters<typeof planSalesReturnInTx>[1];

interface PlanNow { preview: Preview | null; problem: string | null }
const NOT_SHOWN: PlanNow = { preview: null, problem: null };

async function planNow(db: Tx, body: Body): Promise<PlanNow> {
  try {
    return { preview: salesReturnPreviewBody(await planSalesReturnInTx(db, body, { lock: false })), problem: null };
  } catch (error) {
    if (error instanceof BusinessError) return { preview: null, problem: error.message };
    throw error;
  }
}

const shownValues = (preview: Preview): ShownValues => Object.fromEntries(SHOWN_VALUES.map((key) => [key, preview[key]])) as ShownValues;

/** The figures, and a refusal that can quote balances, are for who may open sales returns or decides this request. */
const maySeeFigures = async (requestedBy: string, reader: DocumentReader): Promise<boolean> =>
  (await can(reader.role, 'sales_return', 'view')) || (reader.userId !== requestedBy && (await canDecideApprovals(reader.role)));

/** null for another document type, or a payload or invoice that can no longer be read. */
export async function salesReturnApprovalView(
  db: Tx, request: Pick<ApprovalRequest, 'documentType' | 'status' | 'payload' | 'requestedBy'>, reader: DocumentReader,
): Promise<SalesReturnApprovalView | null> {
  if (request.documentType !== 'SalesReturn') return null;
  const parsed = CreateSalesReturnSchema.safeParse(request.payload);
  if (!parsed.success || !parsed.data.salesInvoiceId) return null;
  const body = invoiceReturn(parsed.data);
  const invoice = await db.salesInvoice.findUnique({
    where: { id: body.salesInvoiceId },
    select: {
      invoiceNumber: true, customer: { select: { name: true } },
      items: {
        select: {
          id: true, itemName: true, unit: true, inventoryItemId: true, warehouseId: true,
          deliveryOrderItem: { select: { warehouseId: true, stockMovement: { select: { warehouseId: true } } } },
        },
      },
    },
  });
  if (!invoice) return null;
  const open = OPEN_STATUSES.includes(request.status) && (await maySeeFigures(request.requestedBy, reader));
  const { preview, problem } = open ? await planNow(db, body) : NOT_SHOWN;
  const source = new Map(invoice.items.map((i) => [i.id, i]));
  // From the request, not the plan: a refused plan has no lines.
  const planned = body.items.map((line) => {
    const item = source.get(line.salesInvoiceItemId);
    const restock = line.restock !== false && !!item?.inventoryItemId;
    const from = restock && item ? deliveredFromWarehouse(item) : null;
    return { line, item, restock, from, to: restock ? line.warehouseId || from : null };
  });
  const warehouses = await db.warehouse.findMany({ where: { id: { in: planned.flatMap(({ from, to }) => [from, to]).filter((id) => id !== null) } }, select: { id: true, name: true } });
  const nameOf = (id: string | null) => (id ? warehouses.find((w) => w.id === id)?.name ?? id : null);
  return {
    invoiceNumber: invoice.invoiceNumber,
    customerName: invoice.customer.name,
    reason: body.reason ?? null,
    lines: planned.map(({ line, item, restock, from, to }, i) => ({
      itemName: item?.itemName ?? '—', quantity: line.quantity, unit: item?.unit ?? '',
      restock, warehouse: nameOf(to), deliveredFrom: from === to ? null : nameOf(from), total: preview?.lines[i]?.total ?? null,
    })),
    values: preview && shownValues(preview),
    problem,
  };
}
