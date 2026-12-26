// GA Material Request (MR): internal sparepart procurement for EAM, mounted with requirePerm('ga_material_request') in index.ts.
// Flow: DRAFT -> SUBMITTED -> APPROVED -> per-item procurement -> RECEIVE (atomic stock in) -> FULFILLED. No GL posting or PurchaseOrder.
// RECEIVE never creates an inventory item from itemName alone (categoryId is NOT NULL): the body must give inventoryItemId or newItem { sku, categoryId }.

import { Router, type Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import Decimal from 'decimal.js';
import { prisma } from '../../lib/prisma';
import { AuthRequest } from '../../middleware/auth';
import { humanOnlyWhen } from '../../middleware/humanOnly';
import { validateGaBody } from './inputMessages';
import { BusinessError, handleRouteError } from '../../utils/errors';
import { logger } from '../../lib/logger';
import { parseListPaging, parseSort } from '../../utils/listQuery';
import { assertBillNotPosted } from '../../services/gaBillGuard';
import { lockMaterialRequest } from '../../services/gaFinance';
import {
  DEFAULT_MR_SORT,
  MR_SORT_FIELDS,
  buildMaterialRequestWhere,
  countByStatus,
  materialRequestOrderBy,
} from '../../services/gaMaterialRequestList';

const router = Router();

// Validation schemas

const MrItemInputSchema = z.object({
  inventoryItemId: z.string().min(1).optional().nullable(),
  itemName: z.string().min(1, 'Nama barang wajib diisi.').max(200),
  sku: z.string().max(100).optional().nullable(),
  uom: z.string().min(1, 'Satuan (UOM) wajib diisi.').max(50),
  quantity: z.number().positive('Qty harus lebih dari 0.'),
  notes: z.string().max(500).optional().nullable(),
});

const CreateMrSchema = z.object({
  workOrderId: z.string().min(1).optional().nullable(),
  assetId: z.string().min(1).optional().nullable(),
  machineTarget: z.string().max(200).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  items: z.array(MrItemInputSchema).min(1, 'Minimal satu item.'),
});

const UpdateMrSchema = z.object({
  assetId: z.string().min(1).optional().nullable(),
  machineTarget: z.string().max(200).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  items: z.array(MrItemInputSchema).min(1, 'Minimal satu item.'),
});

const RejectSchema = z.object({
  reason: z.string().min(1, 'Alasan wajib diisi.').max(500),
});

const PROCUREMENT_STATUS = ['REQUESTED', 'QUOTED', 'ORDERED', 'RECEIVED', 'CANCELLED'] as const;

const ProcurementUpdateSchema = z.object({
  vendorName: z.string().max(200).optional().nullable(),
  unitPrice: z.number().nonnegative().optional(),
  poNumber: z.string().max(100).optional().nullable(),
  // RECEIVED/CANCELLED dikelola lewat endpoint khusus (receive) atau bila
  // memang sekadar penanda status non-stok — izinkan tapi jangan sentuh stok di sini.
  procurementStatus: z.enum(PROCUREMENT_STATUS).optional(),
});

const ReceiveSchema = z.object({
  receivedQty: z.number().positive('Qty diterima harus lebih dari 0.'),
  locationId: z.string().min(1, 'Lokasi gudang wajib dipilih.'),
  inventoryItemId: z.string().min(1).optional().nullable(),
  newItem: z
    .object({
      sku: z.string().min(1, 'SKU wajib diisi.').max(100),
      categoryId: z.string().min(1, 'Kategori wajib dipilih.'),
    })
    .optional()
    .nullable(),
});

/** Generate next MR code MR-YYYY-NNNN, serialized via a year-scoped advisory lock. */
async function generateMaterialRequestCode(tx: Prisma.TransactionClient): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `MR-${year}-`;
  const lockKey = 0xa71000 + (year - 2000);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKey})`;

  const latest = await tx.gaMaterialRequest.findFirst({
    where: { code: { startsWith: prefix } },
    orderBy: { code: 'desc' },
    select: { code: true },
  });

  const lastSeq = latest ? parseInt(latest.code.slice(prefix.length), 10) : 0;
  const next = Number.isFinite(lastSeq) ? lastSeq + 1 : 1;
  return `${prefix}${String(next).padStart(4, '0')}`;
}

const mrItemInclude = {
  inventoryItem: { select: { id: true, sku: true, name: true, uom: true } },
  receivedIntoLocation: { select: { id: true, code: true, name: true } },
} as const;

// List and detail

// GET /material-requests: without `page` returns a bare array (legacy callers);
// with `page` returns `{ data, total, page, limit }` (limit <= 200) with filters, search and sort.
router.get('/', async (req: AuthRequest, res) => {
  try {
    if (req.query.page !== undefined) return await listMaterialRequestsPaged(req, res);
    const where: Prisma.GaMaterialRequestWhereInput = {};
    if (req.query.status) where.status = req.query.status as Prisma.EnumGaMaterialRequestStatusFilter['equals'];
    if (req.query.workOrderId) where.workOrderId = String(req.query.workOrderId);
    if (req.query.mine === 'true' && req.user) where.requestedById = req.user.userId;

    const items = await prisma.gaMaterialRequest.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }],
      include: {
        asset: { select: { id: true, code: true, name: true } },
        workOrder: { select: { id: true, code: true } },
        items: { select: { id: true, itemName: true, quantity: true, uom: true, procurementStatus: true } },
        _count: { select: { items: true } },
      },
    });
    return res.json(items);
  } catch (error) {
    return handleRouteError(res, error, 'GET /ga/material-requests', 'Gagal mengambil daftar permintaan barang.');
  }
});

const MR_LIST_INCLUDE = {
  asset: { select: { id: true, code: true, name: true } },
  workOrder: { select: { id: true, code: true } },
  items: { select: { id: true, itemName: true, quantity: true, uom: true, procurementStatus: true } },
  _count: { select: { items: true } },
} as const;

async function listMaterialRequestsPaged(req: AuthRequest, res: Response) {
  const query = req.query as Record<string, unknown>;
  const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 200 });
  const filter = buildMaterialRequestWhere(query, { userId: req.user?.userId });
  if (!filter.ok) return res.status(400).json({ error: filter.error });
  const sort = parseSort(query.sort, MR_SORT_FIELDS, DEFAULT_MR_SORT);

  const [items, total] = await prisma.$transaction([
    prisma.gaMaterialRequest.findMany({
      where: filter.where,
      orderBy: materialRequestOrderBy(sort),
      skip,
      take: limit,
      include: MR_LIST_INCLUDE,
    }),
    prisma.gaMaterialRequest.count({ where: filter.where }),
  ]);
  const ids = [...new Set(items.map((m) => m.requestedById))];
  const users = ids.length
    ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } })
    : [];
  const names = new Map(users.map((u) => [u.id, u.fullName]));
  const data = items.map((m) => ({
    ...m,
    requester: { id: m.requestedById, fullName: names.get(m.requestedById) ?? null },
  }));
  return res.json({ data, total, page, limit });
}

// GET /material-requests/summary — counts per status for the list filters
// (the status filter itself is ignored so every status keeps its count):
// { total, byStatus: { DRAFT, SUBMITTED, … } }. Declared before '/:id'.
router.get('/summary', async (req: AuthRequest, res) => {
  try {
    const filter = buildMaterialRequestWhere(req.query as Record<string, unknown>, {
      userId: req.user?.userId,
      ignoreStatus: true,
    });
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const groups = await prisma.gaMaterialRequest.groupBy({
      by: ['status'],
      where: filter.where,
      _count: { _all: true },
    });
    const byStatus = countByStatus(groups);
    const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
    return res.json({ total, byStatus });
  } catch (error) {
    return handleRouteError(res, error, 'GET /ga/material-requests/summary', 'Gagal mengambil ringkasan permintaan barang.');
  }
});

// GET /material-requests/:id — detail + items + WO ref + asset
router.get('/:id', async (req: AuthRequest, res) => {
  try {
    const mr = await prisma.gaMaterialRequest.findUnique({
      where: { id: String(req.params.id) },
      include: {
        asset: { select: { id: true, code: true, name: true } },
        workOrder: { select: { id: true, code: true, title: true, status: true } },
        items: { include: mrItemInclude, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!mr) return res.status(404).json({ error: 'Permintaan barang tidak ditemukan.' });
    // Same requester shape as the list, so deep links do not depend on the list page.
    const user = await prisma.user.findUnique({
      where: { id: mr.requestedById },
      select: { fullName: true },
    });
    return res.json({ ...mr, requester: { id: mr.requestedById, fullName: user?.fullName ?? null } });
  } catch (error) {
    return handleRouteError(res, error, 'GET /ga/material-requests/:id', 'Gagal mengambil detail permintaan barang.');
  }
});

// Create

/** Shared MR create logic (dipakai endpoint standalone & dari-WO). */
async function createMaterialRequest(
  userId: string,
  input: {
    workOrderId?: string | null;
    assetId?: string | null;
    machineTarget?: string | null;
    notes?: string | null;
    items: z.infer<typeof MrItemInputSchema>[];
  },
) {
  return prisma.$transaction(async (tx) => {
    if (input.workOrderId) {
      const wo = await tx.gaWorkOrder.findUnique({ where: { id: input.workOrderId }, select: { id: true } });
      if (!wo) throw new BusinessError('Work order tidak ditemukan.');
    }
    if (input.assetId) {
      const asset = await tx.gaAsset.findUnique({ where: { id: input.assetId }, select: { id: true } });
      if (!asset) throw new BusinessError('Aset tidak ditemukan.');
    }
    // Validasi referensi item existing (bila diisi).
    const linkedIds = input.items.map((it) => it.inventoryItemId).filter((v): v is string => !!v);
    if (linkedIds.length > 0) {
      const found = await tx.gaInventoryItem.count({ where: { id: { in: linkedIds } } });
      if (found !== new Set(linkedIds).size) throw new BusinessError('Sebagian item inventory tidak ditemukan.');
    }

    const code = await generateMaterialRequestCode(tx);
    return tx.gaMaterialRequest.create({
      data: {
        code,
        status: 'DRAFT',
        workOrderId: input.workOrderId ?? null,
        assetId: input.assetId ?? null,
        machineTarget: input.machineTarget ?? null,
        notes: input.notes ?? null,
        requestedById: userId,
        requestedAt: new Date(),
        items: {
          create: input.items.map((it) => ({
            inventoryItemId: it.inventoryItemId ?? null,
            itemName: it.itemName,
            sku: it.sku ?? null,
            uom: it.uom,
            quantity: new Prisma.Decimal(it.quantity),
            notes: it.notes ?? null,
          })),
        },
      },
      select: { id: true, code: true },
    });
  });
}

// POST /material-requests — buat MR standalone atau ter-link WO
router.post('/', async (req: AuthRequest, res) => {
  const input = validateGaBody(CreateMrSchema, req.body, res);
  if (!input) return;
  try {
    const created = await createMaterialRequest(req.user!.userId, input);
    return res.status(201).json(created);
  } catch (error) {
    return handleRouteError(res, error, 'POST /ga/material-requests', 'Gagal membuat permintaan barang.');
  }
});

// POST /material-requests/from-work-order/:workOrderId — buat MR LANGSUNG dari WO.
// Prefill workOrderId + asset dari WO; body cukup { machineTarget?, notes?, items[] }.
const FromWoSchema = z.object({
  machineTarget: z.string().max(200).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  items: z.array(MrItemInputSchema).min(1, 'Minimal satu item.'),
});
router.post('/from-work-order/:workOrderId', async (req: AuthRequest, res) => {
  const input = validateGaBody(FromWoSchema, req.body, res);
  if (!input) return;
  try {
    const wo = await prisma.gaWorkOrder.findUnique({
      where: { id: String(req.params.workOrderId) },
      select: { id: true, assetId: true },
    });
    if (!wo) return res.status(404).json({ error: 'Work order tidak ditemukan.' });
    const created = await createMaterialRequest(req.user!.userId, {
      workOrderId: wo.id,
      assetId: wo.assetId,
      machineTarget: input.machineTarget ?? null,
      notes: input.notes ?? null,
      items: input.items,
    });
    return res.status(201).json(created);
  } catch (error) {
    return handleRouteError(res, error, 'POST /ga/material-requests/from-work-order/:workOrderId', 'Gagal membuat permintaan barang dari WO.');
  }
});

// Edit (DRAFT only)

// PUT /material-requests/:id — edit header + ganti seluruh items (hanya DRAFT)
router.put('/:id', async (req: AuthRequest, res) => {
  const input = validateGaBody(UpdateMrSchema, req.body, res);
  if (!input) return;
  try {
    await prisma.$transaction(async (tx) => {
      await lockMaterialRequest(tx, String(req.params.id));
      const mr = await tx.gaMaterialRequest.findUnique({ where: { id: String(req.params.id) }, select: { id: true, status: true } });
      if (!mr) throw new BusinessError('Permintaan barang tidak ditemukan.');
      if (mr.status !== 'DRAFT') throw new BusinessError('Hanya MR berstatus DRAFT yang bisa diubah.');

      if (input.assetId) {
        const asset = await tx.gaAsset.findUnique({ where: { id: input.assetId }, select: { id: true } });
        if (!asset) throw new BusinessError('Aset tidak ditemukan.');
      }
      const linkedIds = input.items.map((it) => it.inventoryItemId).filter((v): v is string => !!v);
      if (linkedIds.length > 0) {
        const found = await tx.gaInventoryItem.count({ where: { id: { in: linkedIds } } });
        if (found !== new Set(linkedIds).size) throw new BusinessError('Sebagian item inventory tidak ditemukan.');
      }

      await tx.gaMaterialRequestItem.deleteMany({ where: { materialRequestId: mr.id } });
      await tx.gaMaterialRequest.update({
        where: { id: mr.id },
        data: {
          assetId: input.assetId ?? null,
          machineTarget: input.machineTarget ?? null,
          notes: input.notes ?? null,
          items: {
            create: input.items.map((it) => ({
              inventoryItemId: it.inventoryItemId ?? null,
              itemName: it.itemName,
              sku: it.sku ?? null,
              uom: it.uom,
              quantity: new Prisma.Decimal(it.quantity),
              notes: it.notes ?? null,
            })),
          },
        },
      });
    });
    return res.json({ id: String(req.params.id) });
  } catch (error) {
    return handleRouteError(res, error, 'PUT /ga/material-requests/:id', 'Gagal mengubah permintaan barang.');
  }
});

// Lifecycle

/** Status transition with a BusinessError guard, under the row lock a pay takes too. A posted MR is not cancelled. */
async function transitionStatus(
  id: string,
  allowedFrom: string[],
  data: Prisma.GaMaterialRequestUpdateInput,
  errMsg: (cur: string) => string,
) {
  return prisma.$transaction(async (tx) => {
    await lockMaterialRequest(tx, id);
    const mr = await tx.gaMaterialRequest.findUnique({
      where: { id }, select: { id: true, status: true, journalEntryId: true, purchaseInvoiceId: true },
    });
    if (!mr) throw new BusinessError('Permintaan barang tidak ditemukan.');
    if (data.status === 'CANCELLED') {
      await assertBillNotPosted(tx, mr, (number) =>
        `MR ini sudah diposting (${number}). Batalkan dulu tagihannya lewat Pengajuan Pembayaran → Tagihan EAM sebelum membatalkan MR.`);
    }
    if (!allowedFrom.includes(mr.status)) throw new BusinessError(errMsg(mr.status));
    return tx.gaMaterialRequest.update({ where: { id: mr.id }, data, select: { id: true, status: true } });
  });
}

// PATCH /:id/submit — DRAFT → SUBMITTED
router.patch('/:id/submit', async (req: AuthRequest, res) => {
  try {
    const out = await transitionStatus(
      String(req.params.id),
      ['DRAFT'],
      { status: 'SUBMITTED' },
      (cur) => `Tidak bisa mengajukan MR berstatus ${cur}.`,
    );
    return res.json(out);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ga/material-requests/:id/submit', 'Gagal mengajukan permintaan barang.');
  }
});

// PATCH /:id/approve — SUBMITTED → APPROVED
// Approval memakai izin edit modul ga_material_request (router-level requirePerm),
// bukan capability terpisah — konsisten dgn pola lifecycle di maintenance.ts.
router.patch('/:id/approve', humanOnlyWhen('putusan_oleh_orang'), async (req: AuthRequest, res) => {
  try {
    const out = await transitionStatus(
      String(req.params.id),
      ['SUBMITTED'],
      { status: 'APPROVED', approvedById: req.user!.userId, approvedAt: new Date() },
      (cur) => `Tidak bisa menyetujui MR berstatus ${cur}.`,
    );
    return res.json(out);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ga/material-requests/:id/approve', 'Gagal menyetujui permintaan barang.');
  }
});

// PATCH /:id/reject — SUBMITTED → REJECTED
router.patch('/:id/reject', humanOnlyWhen('putusan_oleh_orang'), async (req: AuthRequest, res) => {
  const input = validateGaBody(RejectSchema, req.body, res);
  if (!input) return;
  try {
    const out = await transitionStatus(
      String(req.params.id),
      ['SUBMITTED'],
      { status: 'REJECTED', rejectedById: req.user!.userId, rejectedAt: new Date(), rejectReason: input.reason },
      (cur) => `Tidak bisa menolak MR berstatus ${cur}.`,
    );
    return res.json(out);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ga/material-requests/:id/reject', 'Gagal menolak permintaan barang.');
  }
});

// PATCH /:id/cancel — DRAFT/SUBMITTED/APPROVED → CANCELLED
router.patch('/:id/cancel', async (req: AuthRequest, res) => {
  try {
    const out = await transitionStatus(
      String(req.params.id),
      ['DRAFT', 'SUBMITTED', 'APPROVED'],
      { status: 'CANCELLED' },
      (cur) => `Tidak bisa membatalkan MR berstatus ${cur}.`,
    );
    return res.json(out);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ga/material-requests/:id/cancel', 'Gagal membatalkan permintaan barang.');
  }
});

// Procurement (per item)

// PATCH /:id/items/:itemId/procurement — update vendor/harga/PO/status (non-stok)
router.patch('/:id/items/:itemId/procurement', async (req: AuthRequest, res) => {
  const input = validateGaBody(ProcurementUpdateSchema, req.body, res);
  if (!input) return;
  try {
    const result = await prisma.$transaction(async (tx) => {
      // The bill amount is the sum of the item prices: lock the MR so a pay sees this price or the old one.
      await lockMaterialRequest(tx, String(req.params.id));
      const item = await tx.gaMaterialRequestItem.findFirst({
        where: { id: String(req.params.itemId), materialRequestId: String(req.params.id) },
        select: {
          id: true, procurementStatus: true, unitPrice: true,
          materialRequest: { select: { status: true, journalEntryId: true, purchaseInvoiceId: true } },
        },
      });
      if (!item) throw new BusinessError('Item permintaan tidak ditemukan.');
      const mrStatus = item.materialRequest.status;
      if (['REJECTED', 'CANCELLED'].includes(mrStatus)) {
        throw new BusinessError(`Tidak bisa mengubah procurement pada MR berstatus ${mrStatus}.`);
      }
      // Guard: RECEIVED tidak boleh di-set manual lewat endpoint ini (harus lewat receive).
      if (input.procurementStatus === 'RECEIVED' && item.procurementStatus !== 'RECEIVED') {
        throw new BusinessError('Status RECEIVED hanya bisa lewat aksi Terima Barang (receive).');
      }
      if (input.unitPrice !== undefined && !item.unitPrice.equals(input.unitPrice)) {
        await assertBillNotPosted(tx, item.materialRequest, (number) =>
          `MR ini sudah diposting (${number}). Batalkan dulu tagihannya lewat Pengajuan Pembayaran → Tagihan EAM sebelum mengubah harga satuan.`);
      }
      const data: Prisma.GaMaterialRequestItemUpdateInput = {};
      if (input.vendorName !== undefined) data.vendorName = input.vendorName ?? null;
      if (input.unitPrice !== undefined) data.unitPrice = new Prisma.Decimal(input.unitPrice);
      if (input.poNumber !== undefined) data.poNumber = input.poNumber ?? null;
      if (input.procurementStatus !== undefined) data.procurementStatus = input.procurementStatus;
      return tx.gaMaterialRequestItem.update({ where: { id: item.id }, data, select: { id: true, procurementStatus: true } });
    });
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ga/material-requests/:id/items/:itemId/procurement', 'Gagal mengubah procurement item.');
  }
});

// Receive: atomic stock in to GA inventory

// PATCH /:id/items/:itemId/receive
// One transaction: resolve or create the item, atomic upsert into GaStockByLocation, IN movement (referenceNo MR_<code>).
// The MR becomes FULFILLED once every item is RECEIVED or CANCELLED.
router.patch('/:id/items/:itemId/receive', async (req: AuthRequest, res) => {
  const input = validateGaBody(ReceiveSchema, req.body, res);
  if (!input) return;
  try {
    const result = await prisma.$transaction(async (tx) => {
      // A pay racing this receipt would otherwise have its PAID status overwritten with FULFILLED.
      await lockMaterialRequest(tx, String(req.params.id));
      const mr = await tx.gaMaterialRequest.findUnique({
        where: { id: String(req.params.id) },
        select: { id: true, code: true, status: true },
      });
      if (!mr) throw new BusinessError('Permintaan barang tidak ditemukan.');
      if (mr.status !== 'APPROVED') {
        throw new BusinessError(`Barang hanya bisa diterima saat MR berstatus APPROVED (sekarang ${mr.status}).`);
      }

      const item = await tx.gaMaterialRequestItem.findFirst({
        where: { id: String(req.params.itemId), materialRequestId: mr.id },
      });
      if (!item) throw new BusinessError('Item permintaan tidak ditemukan.');
      if (item.procurementStatus === 'RECEIVED') throw new BusinessError('Item ini sudah diterima.');
      if (item.procurementStatus === 'CANCELLED') throw new BusinessError('Item ini sudah dibatalkan.');

      const location = await tx.gaLocation.findUnique({ where: { id: input.locationId }, select: { id: true } });
      if (!location) throw new BusinessError('Lokasi gudang tidak ditemukan.');

      // Resolve inventory item target (lihat catatan desain di header file).
      let inventoryItemId = item.inventoryItemId ?? input.inventoryItemId ?? null;
      if (!inventoryItemId) {
        if (!input.newItem) {
          throw new BusinessError(
            'Item belum tertaut ke inventaris GA. Pilih item inventaris yang ada, atau isi SKU + kategori untuk membuat item baru.',
          );
        }
        const category = await tx.gaInventoryCategory.findUnique({ where: { id: input.newItem.categoryId }, select: { id: true } });
        if (!category) throw new BusinessError('Kategori inventaris tidak ditemukan.');
        const dupe = await tx.gaInventoryItem.findUnique({ where: { sku: input.newItem.sku }, select: { id: true } });
        if (dupe) throw new BusinessError(`SKU "${input.newItem.sku}" sudah dipakai item lain. Pilih item itu atau gunakan SKU lain.`);
        const newItem = await tx.gaInventoryItem.create({
          data: {
            sku: input.newItem.sku,
            name: item.itemName,
            categoryId: input.newItem.categoryId,
            uom: item.uom,
          },
          select: { id: true },
        });
        inventoryItemId = newItem.id;
      } else {
        const exists = await tx.gaInventoryItem.findUnique({ where: { id: inventoryItemId }, select: { id: true } });
        if (!exists) throw new BusinessError('Item inventaris tidak ditemukan.');
      }

      const qty = new Decimal(input.receivedQty);

      // Atomic upsert + increment (Postgres ON CONFLICT) — kebalikan dari konsumsi part.
      await tx.$queryRaw`
        INSERT INTO "ga_stock_by_location" ("id", "item_id", "location_id", "quantity", "updated_at")
        VALUES (gen_random_uuid()::text, ${inventoryItemId}, ${input.locationId}, ${qty.toString()}::numeric, NOW())
        ON CONFLICT ("item_id", "location_id")
        DO UPDATE SET "quantity" = "ga_stock_by_location"."quantity" + ${qty.toString()}::numeric, "updated_at" = NOW()
        RETURNING "quantity"
      `;

      await tx.gaInventoryMovement.create({
        data: {
          itemId: inventoryItemId,
          type: 'IN',
          quantity: qty.toNumber(),
          fromLocationId: null,
          toLocationId: input.locationId,
          referenceNo: `MR_${mr.code}`,
          notes: `Penerimaan sparepart dari MR ${mr.code}`,
          createdBy: req.user!.userId,
        },
      });

      await tx.gaMaterialRequestItem.update({
        where: { id: item.id },
        data: {
          inventoryItemId,
          procurementStatus: 'RECEIVED',
          receivedQty: qty,
          receivedAt: new Date(),
          receivedIntoLocationId: input.locationId,
        },
      });

      // Auto-fulfill: semua item sudah RECEIVED atau CANCELLED → MR FULFILLED.
      const remaining = await tx.gaMaterialRequestItem.count({
        where: { materialRequestId: mr.id, procurementStatus: { notIn: ['RECEIVED', 'CANCELLED'] } },
      });
      if (remaining === 0) {
        await tx.gaMaterialRequest.update({ where: { id: mr.id }, data: { status: 'FULFILLED' } });
      }

      logger.info(
        { materialRequestId: mr.id, itemId: item.id, inventoryItemId, qty: qty.toString(), locationId: input.locationId },
        'MR item received into GA stock',
      );
      return { itemId: item.id, inventoryItemId, fulfilled: remaining === 0 };
    });
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ga/material-requests/:id/items/:itemId/receive', 'Gagal menerima barang.');
  }
});

export default router;
export { createMaterialRequest, CreateMrSchema, MrItemInputSchema };
