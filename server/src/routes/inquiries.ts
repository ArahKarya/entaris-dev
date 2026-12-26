import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { BusinessError, handleRouteError } from '../utils/errors';
import { validateBody } from '../utils/validate';
import {
  CreateInquirySchema,
  UpdateInquirySchema,
  InquiryStatusUpdateSchema,
} from '../utils/schemas';
import { logger } from '../lib/logger';
import { assertSalesOwner } from '../services/crm/salesOwner';
import { isServiceAccount } from '../services/serviceAccount';
import { parseListPaging, parseSort } from '../utils/listQuery';
import {
  buildInquiryWhere,
  DEFAULT_INQUIRY_SORT,
  INQUIRY_SORT_FIELDS,
  inquiryOrderBy,
  summarizeInquiries,
} from '../services/inquiryList';

const router = Router();

// GET / list
// Query: page, limit (≤500), status, channel, partyId, startDate, endDate
// (YYYY-MM-DD), search (number / prospect / customer), sort (e.g. "-date").
// → { data, total, page, limit }
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit: take, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 500 });
    const filter = buildInquiryWhere(query);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const { where } = filter;
    const sort = parseSort(query.sort, INQUIRY_SORT_FIELDS, DEFAULT_INQUIRY_SORT);

    const [data, total] = await Promise.all([
      prisma.inquiry.findMany({
        where,
        include: {
          party: { select: { id: true, name: true, phone: true, email: true } },
          items: true,
          quotation: { select: { id: true, quotationNumber: true, status: true } },
          user: { select: { id: true, fullName: true } },
          salesOwner: { select: { id: true, fullName: true } },
        },
        orderBy: inquiryOrderBy(sort),
        skip,
        take,
      }),
      prisma.inquiry.count({ where }),
    ]);

    return res.json({ data, total, page, limit: take });
  } catch (error) {
    return handleRouteError(res, error, 'GET /inquiries', 'Gagal mengambil data pertanyaan Customer.');
  }
});

// GET /summary
// KPI counts for the same filters as the list. Declared before /:id.
router.get('/summary', async (req, res) => {
  try {
    const filter = buildInquiryWhere(req.query as Record<string, unknown>);
    if (!filter.ok) return res.status(400).json({ error: filter.error });
    const groups = await prisma.inquiry.groupBy({
      by: ['status'],
      where: filter.where,
      _count: { _all: true },
    });
    return res.json(summarizeInquiries(groups));
  } catch (error) {
    return handleRouteError(res, error, 'GET /inquiries/summary', 'Gagal menghitung ringkasan pertanyaan Customer.');
  }
});

// GET /stats
router.get('/stats', async (req, res) => {
  try {
    const { from, to } = req.query;
    const where: Prisma.InquiryWhereInput = {};
    if (from || to) {
      where.date = {};
      if (from) (where.date as any).gte = new Date(String(from));
      if (to) (where.date as any).lte = new Date(String(to) + 'T23:59:59.999Z');
    }
    const grouped = await prisma.inquiry.groupBy({
      by: ['status'],
      where,
      _count: { _all: true },
    });
    const counts: Record<string, number> = { Baru: 0, Diproses: 0, Dikonversi: 0, Hilang: 0, Ditutup: 0 };
    for (const g of grouped) counts[g.status] = g._count._all;
    const total = Object.values(counts).reduce((s, n) => s + n, 0);
    const conversionRate = total > 0 ? Math.round((counts.Dikonversi / total) * 100) : 0;
    return res.json({ counts, total, conversionRate });
  } catch (error) {
    return handleRouteError(res, error, 'GET /inquiries/stats', 'Gagal mengambil statistik pertanyaan Customer.');
  }
});

// GET /:id detail
router.get('/:id', async (req, res) => {
  try {
    const inquiry = await prisma.inquiry.findUnique({
      where: { id: req.params.id as string },
      include: {
        party: true,
        items: true,
        quotation: { select: { id: true, quotationNumber: true, status: true, grandTotal: true } },
        user: { select: { id: true, fullName: true } },
        salesOwner: { select: { id: true, fullName: true } },
      },
    });
    if (!inquiry) return res.status(404).json({ error: 'Pertanyaan Customer tidak ditemukan.' });
    return res.json(inquiry);
  } catch (error) {
    return handleRouteError(res, error, 'GET /inquiries/:id', 'Gagal mengambil detail pertanyaan Customer.');
  }
});

// POST / create
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateInquirySchema, req.body, res);
  if (!body) return;

  try {
    const date = new Date(body.date);
    if (isNaN(date.getTime())) throw new BusinessError('Format tanggal tidak valid.');

    const result = await prisma.$transaction(async (tx) => {
      if (body.salesOwnerId) await assertSalesOwner(tx, body.salesOwnerId);
      // No GL or stock effect: the year only numbers the document, so the period lock does not apply.
      const fy = await getOpenFiscalYear(tx, date, { ignoreLock: true });
      const inquiryNumber = await generateDocumentNumber(tx, 'INQ', date, fy.id);
      // A follow-up owned by the service account would remind nobody.
      const madeBy = (await isServiceAccount(req.user!.userId, tx)) ? null : req.user!.userId;
      return tx.inquiry.create({
        data: {
          inquiryNumber,
          date,
          status: 'Baru',
          channel: body.channel,
          partyId: body.partyId || null,
          prospectName: body.prospectName,
          prospectPhone: body.prospectPhone || null,
          prospectEmail: body.prospectEmail || null,
          itemsMode: body.itemsMode,
          itemsText: body.itemsText || null,
          notes: body.notes || null,
          followUpDate: body.followUpDate ? new Date(body.followUpDate) : null,
          salesOwnerId: body.salesOwnerId === undefined ? madeBy : body.salesOwnerId,
          fiscalYearId: fy.id,
          createdBy: req.user!.userId,
          items: body.items && body.items.length > 0
            ? {
                create: body.items.map((it) => ({
                  itemName: it.itemName,
                  quantity: it.quantity ?? null,
                  unit: it.unit || null,
                  estimatedPrice: it.estimatedPrice ?? null,
                  description: it.description || null,
                })),
              }
            : undefined,
        },
        include: { items: true, party: true },
      });
    });

    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /inquiries', 'Gagal membuat pertanyaan Customer.');
  }
});

// PUT /:id
router.put('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(UpdateInquirySchema, req.body, res);
  if (!body) return;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.inquiry.findUnique({ where: { id: req.params.id as string } });
      if (!existing) throw new BusinessError('Pertanyaan Customer tidak ditemukan.');
      if (existing.status === 'Dikonversi') {
        throw new BusinessError('Pertanyaan Customer yang sudah dikonversi tidak dapat diubah.');
      }

      // Validate only a changed owner, so an inquiry whose owner left can still be edited.
      if (body.salesOwnerId && body.salesOwnerId !== existing.salesOwnerId) await assertSalesOwner(tx, body.salesOwnerId);
      const followUpDate = body.followUpDate ? new Date(body.followUpDate) : null;
      // A moved follow-up date opens the follow-up again.
      const followUpMoved = (followUpDate?.getTime() ?? null) !== (existing.followUpDate?.getTime() ?? null);

      // Replace items
      await tx.inquiryItem.deleteMany({ where: { inquiryId: existing.id } });

      return tx.inquiry.update({
        where: { id: existing.id },
        data: {
          date: new Date(body.date),
          channel: body.channel,
          partyId: body.partyId || null,
          prospectName: body.prospectName,
          prospectPhone: body.prospectPhone || null,
          prospectEmail: body.prospectEmail || null,
          itemsMode: body.itemsMode,
          itemsText: body.itemsText || null,
          notes: body.notes || null,
          followUpDate,
          ...(followUpMoved ? { followUpDoneAt: null } : {}),
          ...(body.salesOwnerId !== undefined ? { salesOwnerId: body.salesOwnerId } : {}),
          items: body.items && body.items.length > 0
            ? {
                create: body.items.map((it) => ({
                  itemName: it.itemName,
                  quantity: it.quantity ?? null,
                  unit: it.unit || null,
                  estimatedPrice: it.estimatedPrice ?? null,
                  description: it.description || null,
                })),
              }
            : undefined,
        },
        include: { items: true, party: true },
      });
    });
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'PUT /inquiries/:id', 'Gagal memperbarui pertanyaan Customer.');
  }
});

// DELETE /:id (only Baru/Diproses, NOT after conversion)
router.delete('/:id', async (req, res) => {
  try {
    const existing = await prisma.inquiry.findUnique({ where: { id: req.params.id as string } });
    if (!existing) return res.status(404).json({ error: 'Pertanyaan Customer tidak ditemukan.' });
    if (existing.status === 'Dikonversi') {
      return res.status(400).json({ error: 'Pertanyaan Customer yang sudah dikonversi tidak dapat dihapus.' });
    }
    await prisma.$transaction([
      // Activities of a prospect (no Customer) have nowhere left to show; Customer activities stay.
      prisma.crmActivity.deleteMany({ where: { inquiryId: existing.id, partyId: null } }),
      prisma.inquiry.delete({ where: { id: existing.id } }),
    ]);
    return res.json({ success: true });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /inquiries/:id', 'Gagal menghapus pertanyaan Customer.');
  }
});

// PATCH /:id/status
// Allowed: Baru ↔ Diproses, Diproses → Hilang/Ditutup. Dikonversi only via convert flow.
router.patch('/:id/status', async (req, res) => {
  const body = validateBody(InquiryStatusUpdateSchema, req.body, res);
  if (!body) return;
  try {
    const existing = await prisma.inquiry.findUnique({ where: { id: req.params.id as string } });
    if (!existing) return res.status(404).json({ error: 'Pertanyaan Customer tidak ditemukan.' });
    if (existing.status === 'Dikonversi') {
      return res.status(400).json({ error: 'Pertanyaan Customer sudah dikonversi, status terkunci.' });
    }
    if (body.status === 'Dikonversi') {
      return res.status(400).json({ error: 'Gunakan endpoint konversi untuk menjadikan Penawaran.' });
    }
    if (body.status === 'Hilang' && (!body.lossReason || body.lossReason.length < 5)) {
      return res.status(400).json({ error: 'Alasan hilang minimal 5 karakter.' });
    }

    const updated = await prisma.inquiry.update({
      where: { id: existing.id },
      data: {
        status: body.status,
        lossReason: body.status === 'Hilang' ? body.lossReason : null,
      },
    });
    return res.json(updated);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /inquiries/:id/status', 'Gagal mengubah status pertanyaan Customer.');
  }
});

// GET /:id/convert-payload
// Prefill data for a quotation. For a prospect (no partyId yet) it adds the Customer at once, which
// the AIRA tool relies on. The form asks with createCustomer=false: partyId stays null and the
// Customer is added when the quotation is saved (POST /quotations with inquiryId).
router.get('/:id/convert-payload', async (req: AuthRequest, res) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const inquiry = await tx.inquiry.findUnique({
        where: { id: req.params.id as string },
        include: { items: true, party: true },
      });
      if (!inquiry) throw new BusinessError('Pertanyaan Customer tidak ditemukan.');
      if (inquiry.status === 'Dikonversi') {
        throw new BusinessError('Pertanyaan Customer sudah dikonversi.');
      }
      if (inquiry.status === 'Hilang' || inquiry.status === 'Ditutup') {
        throw new BusinessError(`Pertanyaan Customer ${inquiry.status} tidak bisa dikonversi.`);
      }

      // Resolve party — auto-create if prospect-only
      let partyId = inquiry.partyId;
      let partyName = inquiry.party?.name ?? inquiry.prospectName;
      if (!partyId && req.query.createCustomer !== 'false') {
        const newParty = await tx.party.create({
          data: {
            name: inquiry.prospectName,
            partyType: 'Customer',
            phone: inquiry.prospectPhone,
            email: inquiry.prospectEmail,
          },
        });
        partyId = newParty.id;
        partyName = newParty.name;
        await tx.inquiry.update({ where: { id: inquiry.id }, data: { partyId } });
      }

      return {
        inquiryId: inquiry.id,
        inquiryNumber: inquiry.inquiryNumber,
        partyId,
        partyName,
        // Pass through items if user used structured mode. Otherwise leave
        // empty — sales rep types items in QuotationModal.
        items: inquiry.itemsMode === 'structured'
          ? inquiry.items.map((it) => ({
              itemName: it.itemName,
              quantity: it.quantity != null ? Number(it.quantity) : 1,
              unit: it.unit ?? 'Kg',
              rate: it.estimatedPrice != null ? Number(it.estimatedPrice) : 0,
              description: it.description,
            }))
          : [],
        itemsText: inquiry.itemsText,
        notes: inquiry.notes,
      };
    });

    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'GET /inquiries/:id/convert-payload', 'Gagal menyiapkan konversi.');
  }
});

// POST /:id/link: attach Quotation after frontend creates it
router.post('/:id/link', async (req, res) => {
  const { quotationId } = req.body ?? {};
  if (!quotationId || typeof quotationId !== 'string') {
    return res.status(400).json({ error: 'quotationId wajib diisi.' });
  }
  try {
    const result = await prisma.$transaction(async (tx) => {
      const inq = await tx.inquiry.findUnique({ where: { id: req.params.id as string } });
      if (!inq) throw new BusinessError('Pertanyaan Customer tidak ditemukan.');
      if (inq.quotationId) throw new BusinessError('Pertanyaan Customer sudah tertaut ke Penawaran lain.');
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new BusinessError('Penawaran tidak ditemukan.');
      return tx.inquiry.update({
        where: { id: inq.id },
        data: { quotationId, status: 'Dikonversi', convertedAt: new Date() },
        include: { quotation: { select: { id: true, quotationNumber: true } } },
      });
    });
    logger.info({ inquiryId: req.params.id, quotationId }, 'Inquiry linked to quotation');
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /inquiries/:id/link', 'Gagal menghubungkan pertanyaan Customer ke penawaran.');
  }
});

export default router;
