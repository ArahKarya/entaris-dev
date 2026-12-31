import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { hasCap } from '../services/permissionService';
import { validateBody } from '../utils/validate';
import { CreateDeliveryOrderSchema } from '../utils/schemas';
import { handleRouteError } from '../utils/errors';
import { submitDeliveryOrderInTx } from '../services/deliveryOrderSubmit';
import { cancelDeliveryOrderInTx } from '../services/deliveryOrderCancel';
import { editDeliveryOrderHeaderInTx, editDeliveryOrderInTx } from '../services/deliveryOrderEdit';
import { createDeliveryOrderFromInvoiceInTx } from '../services/deliveryOrderFromInvoice';
import { isDeliveryOrderBillable, openQuantity } from '../services/deliveryOrderBilling';
import { billingShareOf, loadOrderBilling } from '../services/salesOrderBilling';
import { CreateDOFromInvoiceSchema, PatchDeliveryOrderHeaderSchema } from '../utils/schemas';
import { logger } from '../lib/logger';
import { parseListPaging, parseSort } from '../utils/listQuery';
import {
  buildDeliveryOrderWhere,
  DEFAULT_DELIVERY_ORDER_SORT,
  DELIVERY_ORDER_SORT_FIELDS,
  deliveryOrderOrderBy,
} from '../services/deliveryOrderList';
import { needsApproval } from '../services/approvalGate';
import { noteQueueReason, queueDeliveryOrder } from '../services/deliveryOrderQueue';
import { assertEditKeepsApproval } from '../services/deliveryOrderRules';
import { setNotePricesInTx } from '../services/deliveryPrices';

const router = Router();

const DeliveryOrderPricesSchema = z.object({
  items: z.array(z.object({
    deliveryOrderItemId: z.string().uuid(),
    price: z.coerce.number().min(0, 'Harga tidak boleh negatif.').nullable(),
    discountPct: z.coerce.number().min(0, 'Diskon tidak boleh negatif.').max(100, 'Diskon maksimal 100%.').nullable().optional(),
    taxPct: z.coerce.number().min(0, 'PPN tidak boleh negatif.').max(100, 'PPN maksimal 100%.').nullable().optional(),
  })).min(1, 'Minimal satu item.'),
});

// Akses modul 'delivery_order' di-enforce di mount (index.ts). Cancel = capability
// 'doc.cancel'; bypass stok minus = capability 'inventory.negative_stock'.

// GET / list
// Query: page, limit (≤200), status (Submitted | Invoiced | NotBillable | Cancelled | Draft —
// see services/deliveryOrderList), partyId, startDate, endDate (YYYY-MM-DD),
// search (DO number / customer name / no. mobil), sort (e.g. "-date").
// → { data, total, page, limit }
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    const filter = buildDeliveryOrderWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const sort = parseSort(query.sort, DELIVERY_ORDER_SORT_FIELDS, DEFAULT_DELIVERY_ORDER_SORT);

    const [data, total] = await Promise.all([
      prisma.deliveryOrder.findMany({
        where,
        include: {
          customer: { select: { id: true, name: true } },
          invoice: { select: { id: true, invoiceNumber: true } },
          // Pesanan asal → No. PO pelanggan (customerRefNo) & No. SO tampil di daftar Surat Jalan.
          salesOrder: { select: { id: true, soNumber: true, customerRefNo: true } },
          _count: { select: { items: true } },
        },
        // Default: tanggal terbaru lalu DO number terbesar dalam tanggal yang sama.
        orderBy: deliveryOrderOrderBy(sort),
        skip,
        take,
      }),
      prisma.deliveryOrder.count({ where }),
    ]);

    return res.json({ data, total, page, limit: take });
  } catch (error) {
    return handleRouteError(res, error, 'GET /delivery-orders', 'Gagal mengambil daftar surat jalan.');
  }
});

// GET /pending
// Used by the invoice modal to pick DOs that still have something to bill (services/deliveryOrderBilling.ts).
// Each line carries openQty, what an Invoice can still bill of it: quantity less billed, returned before
// billing and closed. A line without an open quantity is still listed. A note whose lines have no active
// Out movement of its own is left out.
router.get('/pending', async (req, res) => {
  try {
    const { partyId } = req.query;
    if (!partyId || typeof partyId !== 'string') {
      return res.status(400).json({ error: 'partyId wajib diisi.' });
    }
    const notes = await prisma.deliveryOrder.findMany({
      where: { partyId, status: 'Submitted', billingStatus: { in: ['Unbilled', 'Partial'] } },
      include: {
        // salesOrderItem → harga jual, diskon & PPh dari SO, supaya baris invoice
        // dari Surat Jalan terisi otomatis (bukan rate 0).
        items: {
          orderBy: { id: 'asc' },
          include: {
            inventoryItem: true,
            salesOrderItem: { select: { rate: true, discount: true, pphPct: true } },
            stockMovement: { select: { isCancelled: true, referenceType: true, referenceId: true } },
          },
        },
        customer: { select: { id: true, name: true } },
      },
      orderBy: [{ date: 'asc' }, { doNumber: 'asc' }],
    });
    const billable = notes.filter(isDeliveryOrderBillable);
    // The order's reference, PPN, header discount and other charges, and this note's part of them,
    // so the invoice carries what the Sales Order promised.
    const orders = await loadOrderBilling(prisma, billable.map((note) => note.salesOrderId));
    const data = billable.map((note) => {
      const salesOrder = orders.get(note.salesOrderId ?? '') ?? null;
      return {
        ...note,
        salesOrder,
        billingShare: salesOrder && billingShareOf(salesOrder, note.items.map((line) => ({ ...line, quantity: openQuantity(line) }))),
        items: note.items.map(({ stockMovement: _movement, ...line }) => ({ ...line, openQty: openQuantity(line).toNumber() })),
      };
    });
    return res.json(data);
  } catch (error) {
    return handleRouteError(res, error, 'GET /delivery-orders/pending', 'Gagal mengambil daftar surat jalan tertunda.');
  }
});

// GET /:id detail; `invoices` lists every active Invoice that bills a line, `invoice` the first of them.
router.get('/:id', async (req, res) => {
  try {
    const deliveryOrder = await prisma.deliveryOrder.findUnique({
      where: { id: req.params.id as string },
      include: {
        items: {
          include: {
            inventoryItem: true,
            warehouse: true,
            stockMovement: true,
            // Unit of the Sales Order line, for the edit form (a line cannot leave it).
            salesOrderItem: { select: { unit: true } },
          },
        },
        customer: true,
        invoice: { select: { id: true, invoiceNumber: true, status: true, grandTotal: true } },
        // Pesanan asal → No. PO pelanggan & No. SO untuk detail dan PDF Surat Jalan.
        salesOrder: { select: { id: true, soNumber: true, customerRefNo: true } },
        user: { select: { id: true, fullName: true } },
      },
    });
    if (!deliveryOrder) return res.status(404).json({ error: 'Surat jalan tidak ditemukan.' });
    const invoices = await prisma.salesInvoice.findMany({
      where: { status: { not: 'Cancelled' }, items: { some: { deliveryOrderItem: { deliveryOrderId: deliveryOrder.id } } } },
      select: { id: true, invoiceNumber: true, status: true, date: true },
      orderBy: [{ date: 'asc' }, { invoiceNumber: 'asc' }],
    });
    return res.json({ ...deliveryOrder, invoices });
  } catch (error) {
    return handleRouteError(res, error, 'GET /delivery-orders/:id', 'Gagal mengambil detail surat jalan.');
  }
});

// POST / submit
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateDeliveryOrderSchema, req.body, res);
  if (!body) return;

  // Negative stock without its capability, and goods given away by a role without approval.bypass, wait for
  // approval (services/deliveryOrderQueue.ts); the note is made when the request is approved.
  try {
    const reason = await noteQueueReason(body, req.user!.role);
    if (reason) return res.status(202).json(await queueDeliveryOrder({ body, payload: req.body, reason, user: req.user! }));
  } catch (error) {
    return handleRouteError(res, error, 'POST /delivery-orders (approval)', 'Gagal mengajukan surat jalan.');
  }

  try {
    const result = await prisma.$transaction(
      (tx) => submitDeliveryOrderInTx(tx, body, req.user!.userId),
      { timeout: 15000 },
    );
    logger.info({ doId: result?.id, userId: req.user!.userId, negativeBypass: body.allowNegativeStock }, 'Delivery order submitted');
    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /delivery-orders', 'Gagal membuat surat jalan.');
  }
});

// POST /from-invoice/:invoiceId: retroactive DO
// Used when an invoice was entered first (direct-sale) and the physical DO
// paperwork comes later. No stock movements; links to invoice's existing SM.
router.post('/from-invoice/:invoiceId', async (req: AuthRequest, res) => {
  const body = validateBody(CreateDOFromInvoiceSchema, req.body, res);
  if (!body) return;

  try {
    const result = await prisma.$transaction(
      (tx) => createDeliveryOrderFromInvoiceInTx(
        tx,
        { ...body, invoiceId: req.params.invoiceId as string },
        req.user!.userId,
      ),
      { timeout: 15000 },
    );
    logger.info(
      { doId: result.id, invoiceId: req.params.invoiceId, userId: req.user!.userId },
      'Delivery order created from invoice',
    );
    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /delivery-orders/from-invoice/:invoiceId', 'Gagal membuat surat jalan dari invoice.');
  }
});

// PATCH /:id edit header
// Only header fields (notes, nomorMobil, driverName, recipientName): stock, movements and their cost
// do not change. Status must still be Submitted (claimed in the write) and the note's period open.
router.patch('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(PatchDeliveryOrderHeaderSchema, req.body ?? {}, res);
  if (!body) return;
  try {
    const updated = await prisma.$transaction((tx) => editDeliveryOrderHeaderInTx(tx, req.params.id as string, body));
    if (!updated) return res.status(404).json({ error: 'Surat jalan tidak ditemukan.' });
    return res.json(updated);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /delivery-orders/:id', 'Gagal memperbarui surat jalan.');
  }
});

// PUT /:id full edit: reverse old movements, re-apply new items
// Allowed only when DO is Submitted and nothing of it is billed, returned or closed.
// doNumber is preserved. Reversing posted movements needs the doc.cancel capability.
router.put('/:id', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CreateDeliveryOrderSchema, req.body, res);
  if (!body) return;
  if (body.allowNegativeStock && !(await hasCap(req.user!.role, 'inventory.negative_stock'))) {
    return res.status(403).json({ error: 'Hanya Admin yang dapat mengizinkan stok minus.' });
  }
  try {
    const result = await prisma.$transaction(
      async (tx) => {
        if (await needsApproval(req.user!.role)) await assertEditKeepsApproval(tx, req.params.id as string);
        return editDeliveryOrderInTx(tx, req.params.id as string, body, req.user!.userId);
      },
      { timeout: 15000 },
    );
    logger.info({ doId: req.params.id, userId: req.user!.userId, negativeBypass: body.allowNegativeStock }, 'Delivery order edited');
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'PUT /delivery-orders/:id', 'Gagal mengedit surat jalan.');
  }
});

// PUT /:id/prices saves the prices of lines without a Sales Order: for the Invoice prefill and the month-end
// revenue accrual. Lines left out keep their price; price null clears it. No stock moves.
router.put('/:id/prices', async (req: AuthRequest, res) => {
  const body = validateBody(DeliveryOrderPricesSchema, req.body, res);
  if (!body) return;
  try {
    const id = req.params.id as string;
    await prisma.$transaction((tx) => setNotePricesInTx(tx, id, body.items, req.user!.userId), { timeout: 15000 });
    const items = await prisma.deliveryOrderItem.findMany({
      where: { deliveryOrderId: id }, orderBy: { id: 'asc' },
      select: { id: true, itemName: true, quantity: true, unit: true, price: true, priceDiscount: true, priceTaxPct: true, priceSetBy: true, priceSetAt: true },
    });
    return res.json({ id, items });
  } catch (error) {
    return handleRouteError(res, error, 'PUT /delivery-orders/:id/prices', 'Gagal menyimpan harga surat jalan.');
  }
});

// POST /:id/cancel (requires the doc.cancel capability)
router.post('/:id/cancel', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  try {
    const result = await prisma.$transaction(
      (tx) => cancelDeliveryOrderInTx(tx, req.params.id as string, req.user!.userId),
      { timeout: 15000 },
    );
    logger.info({ doId: req.params.id, userId: req.user!.userId }, 'Delivery order cancelled');
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /delivery-orders/:id/cancel', 'Gagal membatalkan surat jalan.');
  }
});

export default router;
