/**
 * What the approval screen shows of a queued sales return. The payload holds only ids and quantities;
 * goods and Customer come from the invoice or the Surat Jalan, the figures from the plan POST /sales-returns/preview and
 * the posting use (services/salesReturnPlan.ts), so the approver sees what approving would post now.
 */
import type { ApprovalRequest, Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { CreateSalesReturnSchema } from '../utils/schemas';
import { canDecideApprovals } from './approvalAuthority';
import type { DocumentReader } from './approvalRequestDocument';
import { can } from './permissionService';
import { planDeliveryReturnInTx } from './salesReturnDeliveryPlan';
import {
  deliveredFromWarehouse, invoiceReturn, isDeliveryReturn, planSalesReturnInTx, salesReturnPreviewBody, type DeliveryReturnInput, type InvoiceReturnInput,
} from './salesReturnPlan';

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
  /** Number of the source: the Invoice, or with `deliveryReturn` the Surat Jalan that is not billed yet. */
  invoiceNumber: string;
  deliveryReturn?: true;
  customerName: string;
  reason: string | null;
  lines: ApprovalViewLine[];
  /** null for a return before billing, which has no Invoice figures; null once the request is decided (the return itself has the posted figures), when `problem` is set, or for a reader without rights to them. */
  values: ShownValues | null;
  /** Why approving would be refused now. */
  problem: string | null;
}

const OPEN_STATUSES: readonly string[] = ['Pending', 'NeedsRevision'];

type Tx = Prisma.TransactionClient;

interface PlanNow<T> { preview: T | null; problem: string | null }
const NOT_SHOWN: PlanNow<never> = { preview: null, problem: null };

async function planNow<T>(plan: () => Promise<T>): Promise<PlanNow<T>> {
  try {
    return { preview: await plan(), problem: null };
  } catch (error) {
    if (error instanceof BusinessError) return { preview: null, problem: error.message };
    throw error;
  }
}

const shownValues = (preview: Preview): ShownValues => Object.fromEntries(SHOWN_VALUES.map((key) => [key, preview[key]])) as ShownValues;

/** The figures, and a refusal that can quote balances, are for who may open sales returns or decides this request. */
const maySeeFigures = async (requestedBy: string, reader: DocumentReader): Promise<boolean> =>
  (await can(reader.role, 'sales_return', 'view')) || (reader.userId !== requestedBy && (await canDecideApprovals(reader.role)));

type Request = Pick<ApprovalRequest, 'documentType' | 'status' | 'payload' | 'requestedBy'>;
type SourceLine = { itemName: string; unit: string; inventoryItemId: string | null } & Parameters<typeof deliveredFromWarehouse>[0];
type PayloadLine = { quantity: number; restock?: boolean; warehouseId?: string | null };

/** The lines as asked for, not as planned: a refused plan has no lines. */
async function viewLines(db: Tx, asked: readonly { line: PayloadLine; item: SourceLine | undefined; total: string | null }[]): Promise<ApprovalViewLine[]> {
  const routed = asked.map(({ line, item, total }) => {
    const restock = line.restock !== false && !!item?.inventoryItemId;
    const from = restock && item ? deliveredFromWarehouse(item) : null;
    return { line, item, total, restock, from, to: restock ? line.warehouseId || from : null };
  });
  const warehouses = await db.warehouse.findMany({ where: { id: { in: routed.flatMap(({ from, to }) => [from, to]).filter((id) => id !== null) } }, select: { id: true, name: true } });
  const nameOf = (id: string | null) => (id ? warehouses.find((w) => w.id === id)?.name ?? id : null);
  return routed.map(({ line, item, total, restock, from, to }) => ({
    itemName: item?.itemName ?? '—', quantity: line.quantity, unit: item?.unit ?? '',
    restock, warehouse: nameOf(to), deliveredFrom: from === to ? null : nameOf(from), total,
  }));
}

const NOTE_LINE = { itemName: true, unit: true, inventoryItemId: true, warehouseId: true, stockMovement: { select: { warehouseId: true } } } as const;

async function invoiceView(db: Tx, body: InvoiceReturnInput, open: boolean): Promise<SalesReturnApprovalView | null> {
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
  const { preview, problem } = open ? await planNow(async () => salesReturnPreviewBody(await planSalesReturnInTx(db, body, { lock: false }))) : NOT_SHOWN;
  const source = new Map(invoice.items.map((i) => [i.id, i]));
  return {
    invoiceNumber: invoice.invoiceNumber, customerName: invoice.customer.name, reason: body.reason ?? null,
    lines: await viewLines(db, body.items.map((line, i) => ({ line, item: source.get(line.salesInvoiceItemId), total: preview?.lines[i]?.total ?? null }))),
    values: preview && shownValues(preview),
    problem,
  };
}

/** Each line at what it gives back: its cost when restocked, and its PPN. */
async function deliveryView(db: Tx, body: DeliveryReturnInput, open: boolean): Promise<SalesReturnApprovalView | null> {
  const note = await db.deliveryOrder.findUnique({
    where: { id: body.deliveryOrderId },
    select: { doNumber: true, customer: { select: { name: true } }, items: { select: { id: true, ...NOTE_LINE } } },
  });
  if (!note) return null;
  const { preview: plan, problem } = open ? await planNow(() => planDeliveryReturnInTx(db, body, { lock: false })) : NOT_SHOWN;
  const source = new Map(note.items.map((i) => [i.id, { ...i, deliveryOrderItem: i }]));
  const totalOf = (i: number): string | null => {
    const line = plan?.lines[i];
    return line ? line.taxAmount.plus(line.restock ? line.value : 0).toFixed(2) : null;
  };
  return {
    invoiceNumber: note.doNumber, deliveryReturn: true, customerName: note.customer.name, reason: body.reason ?? null,
    lines: await viewLines(db, body.items.map((line, i) => ({ line, item: source.get(line.deliveryOrderItemId), total: totalOf(i) }))),
    values: null,
    problem,
  };
}

/** null for another document type, or a payload or source document that can no longer be read. */
export async function salesReturnApprovalView(db: Tx, request: Request, reader: DocumentReader): Promise<SalesReturnApprovalView | null> {
  if (request.documentType !== 'SalesReturn') return null;
  const parsed = CreateSalesReturnSchema.safeParse(request.payload);
  if (!parsed.success) return null;
  const body = invoiceReturn(parsed.data);
  const open = OPEN_STATUSES.includes(request.status) && (await maySeeFigures(request.requestedBy, reader));
  return isDeliveryReturn(body) ? deliveryView(db, body, open) : invoiceView(db, body, open);
}
