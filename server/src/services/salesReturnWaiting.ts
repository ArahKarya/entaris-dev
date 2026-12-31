/**
 * Sales returns that are still approval requests: no return exists yet, so the list of posted returns
 * cannot show them. Requests made on the screen and through AIRA (`ai_tool:sret_create`) both count.
 * They have the shape of a list row (GET /api/sales-returns?status=PendingApproval) without a number.
 * Like the approvals page, a user without approval.view_all sees only what they asked for.
 */
import type { Prisma } from '@prisma/client';
import type { prisma } from '../lib/prisma';
import { AI_TOOL_DOC_PREFIX, AI_TOOL_NEEDS_CHECK } from '../mcp/constants';
import { firstString, parseDateParam } from '../utils/listQuery';

type Db = Prisma.TransactionClient | typeof prisma;

/** Value of the `status` filter that asks for these rows. */
export const SALES_RETURN_WAITING = 'PendingApproval';
const RETURN_TOOL_TYPE = `${AI_TOOL_DOC_PREFIX}sret_create`;
/** Far above what waits at one time; the filters below run on these rows. */
const MAX_WAITING = 500;

interface ReturnBody {
  salesInvoiceId?: unknown;
  deliveryOrderId?: unknown;
  date?: unknown;
  reason?: unknown;
  items?: unknown;
}

export interface WaitingSalesReturn {
  /** The approval request, not a return. */
  id: string;
  returnNumber: null;
  status: typeof SALES_RETURN_WAITING;
  /** Pending | NeedsRevision | NeedsCheck, as on the approvals page. */
  requestStatus: string;
  requestedAt: Date;
  requestedBy: string;
  viaAira: boolean;
  /** YYYY-MM-DD as sent; null when the request has none. */
  date: string | null;
  reason: string | null;
  totalReturn: number;
  customer: { id: string; name: string } | null;
  salesInvoice: { id: string; invoiceNumber: string } | null;
  /** The source of a return before billing. */
  deliveryOrder: { id: string; doNumber: string; noteType: string } | null;
  items: { itemName: string; quantity: number; unit: string }[];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

function bodyOf(documentType: string, payload: unknown): ReturnBody {
  const p = (payload ?? {}) as ReturnBody & { args?: unknown };
  return ((documentType === RETURN_TOOL_TYPE ? p.args : p) ?? {}) as ReturnBody;
}

const linesOf = (body: ReturnBody): { salesInvoiceItemId?: unknown; deliveryOrderItemId?: unknown; quantity?: unknown }[] => (Array.isArray(body.items) ? body.items : []);

async function readWaiting(db: Db, viewer: { userId: string; ownOnly: boolean }, now: Date): Promise<WaitingSalesReturn[]> {
  const requests = await db.approvalRequest.findMany({
    where: {
      documentType: { in: ['SalesReturn', RETURN_TOOL_TYPE] },
      documentId: null,
      status: { in: ['Pending', 'NeedsRevision', AI_TOOL_NEEDS_CHECK] },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      ...(viewer.ownOnly ? { requestedBy: viewer.userId } : {}),
    },
    include: { requester: { select: { fullName: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: MAX_WAITING,
  });
  const bodies = requests.map((r) => bodyOf(r.documentType, r.payload));
  const invoiceIds = [...new Set(bodies.map((b) => text(b.salesInvoiceId)).filter((id): id is string => id !== null))];
  const invoices = invoiceIds.length === 0 ? [] : await db.salesInvoice.findMany({
    where: { id: { in: invoiceIds } },
    select: {
      id: true, invoiceNumber: true, customer: { select: { id: true, name: true } },
      items: { select: { id: true, itemName: true, unit: true } },
    },
  });
  const noteIds = [...new Set(bodies.map((b) => text(b.deliveryOrderId)).filter((id): id is string => id !== null))];
  const notes = noteIds.length === 0 ? [] : await db.deliveryOrder.findMany({
    where: { id: { in: noteIds } },
    select: {
      id: true, doNumber: true, noteType: true, customer: { select: { id: true, name: true } },
      items: { select: { id: true, itemName: true, unit: true } },
    },
  });
  const byId = new Map(invoices.map((i) => [i.id, i]));
  const noteById = new Map(notes.map((n) => [n.id, n]));
  return requests.map((r, i) => {
    const body = bodies[i];
    const invoice = byId.get(text(body.salesInvoiceId) ?? '');
    const note = noteById.get(text(body.deliveryOrderId) ?? '');
    const lines = new Map((invoice?.items ?? note?.items ?? []).map((l) => [l.id, l]));
    return {
      id: r.id,
      returnNumber: null,
      status: SALES_RETURN_WAITING,
      requestStatus: r.status,
      requestedAt: r.createdAt,
      requestedBy: r.requester.fullName,
      viaAira: r.via === 'mcp',
      date: text(body.date)?.slice(0, 10) ?? null,
      reason: text(body.reason),
      totalReturn: Number(r.amount ?? 0),
      customer: invoice?.customer ?? note?.customer ?? null,
      salesInvoice: invoice ? { id: invoice.id, invoiceNumber: invoice.invoiceNumber } : null,
      deliveryOrder: note ? { id: note.id, doNumber: note.doNumber, noteType: note.noteType } : null,
      items: linesOf(body).flatMap((l) => {
        const line = lines.get(text(l.salesInvoiceItemId) ?? text(l.deliveryOrderItemId) ?? '');
        return line ? [{ itemName: line.itemName, quantity: Number(l.quantity ?? 0), unit: line.unit }] : [];
      }),
    };
  });
}

/** One page of waiting returns, with the filters of the list (Customer, invoice, date, search). */
export async function listWaitingSalesReturns(
  db: Db,
  query: Record<string, unknown>,
  viewer: { userId: string; ownOnly: boolean },
  { skip, limit }: { skip: number; limit: number },
  now: Date = new Date(),
): Promise<{ data: WaitingSalesReturn[]; total: number } | { error: string }> {
  const from = parseDateParam(query.startDate);
  const to = parseDateParam(query.endDate);
  if (from === null || to === null) return { error: 'Format tanggal harus YYYY-MM-DD.' };
  const partyId = firstString(query.partyId);
  const invoiceId = firstString(query.salesInvoiceId);
  const search = firstString(query.search)?.toLowerCase();
  const rows = (await readWaiting(db, viewer, now)).filter((r) =>
    (!partyId || r.customer?.id === partyId)
    && (!invoiceId || r.salesInvoice?.id === invoiceId)
    && (!from || (r.date ?? '') >= from)
    && (!to || (r.date !== null && r.date <= to))
    && (!search || [r.customer?.name, r.salesInvoice?.invoiceNumber, r.deliveryOrder?.doNumber].some((v) => v?.toLowerCase().includes(search))));
  return { data: rows.slice(skip, skip + limit), total: rows.length };
}
