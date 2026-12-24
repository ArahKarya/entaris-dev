/**
 * Stock count drafts: /api/stock-opname/drafts, under the 'stock_opname' module gate of
 * routes/stockOpname.ts. Nothing here moves stock or posts (services/inventory/opnameDraft.ts).
 */
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import type { AuthRequest } from '../middleware/auth';
import {
  createOpnameDraft, discardOpnameDraft, listOpnameDrafts, OPNAME_DRAFT_STATUSES, opnameDraftView, updateOpnameDraft, type OpnameDraftStatus,
} from '../services/inventory/opnameDraft';
import { handleRouteError } from '../utils/errors';
import { firstString, parseListPaging } from '../utils/listQuery';
import { CreateOpnameDraftSchema, DiscardOpnameDraftSchema, UpdateOpnameDraftSchema } from '../utils/schemas';
import { validateBody } from '../utils/validate';

const router = Router();

// GET / : { data, total, page, limit }. Query: status, warehouseId, page, limit (default 50, max 200).
router.get('/', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const { page, limit, skip } = parseListPaging(query, { defaultLimit: 50, maxLimit: 200 });
    const status = firstString(query.status) as OpnameDraftStatus | undefined;
    if (status && !OPNAME_DRAFT_STATUSES.includes(status)) return res.status(400).json({ error: 'Status draft tidak dikenal.' });
    const { data, total } = await listOpnameDrafts(prisma, { status, warehouseId: firstString(query.warehouseId), skip, take: limit });
    return res.json({ data, total, page, limit });
  } catch (error) {
    return handleRouteError(res, error, 'GET /stock-opname/drafts', 'Gagal mengambil draf opname.');
  }
});

// GET /:id : the draft with its lines checked against today's system stock as of its date.
// Query: page, limit (default and max 100, which an /mcp answer holds uncut) return one page of the lines;
// without `page`, all of them.
router.get('/:id', async (req, res) => {
  try {
    const query = req.query as Record<string, unknown>;
    const page = query.page === undefined ? undefined : parseListPaging(query, { defaultLimit: 100, maxLimit: 100 });
    return res.json(await opnameDraftView(prisma, req.params.id as string, page));
  } catch (error) {
    return handleRouteError(res, error, 'GET /stock-opname/drafts/:id', 'Gagal mengambil draf opname.');
  }
});

router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateOpnameDraftSchema, req.body, res);
  if (!body) return;
  try {
    return res.status(201).json(await prisma.$transaction((tx) => createOpnameDraft(tx, body, req.user!.userId)));
  } catch (error) {
    return handleRouteError(res, error, 'POST /stock-opname/drafts', 'Gagal menyimpan draf opname.');
  }
});

// PATCH /:id { versi, date?, notes?, items?, hapusItemIds?, bukaLagi?, kembalikanVersi? } answers with the lines in `items` only.
router.patch('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(UpdateOpnameDraftSchema, req.body, res);
  if (!body) return;
  try {
    return res.json(await prisma.$transaction((tx) => updateOpnameDraft(tx, req.params.id as string, body, req.user!.userId)));
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /stock-opname/drafts/:id', 'Gagal menyimpan draf opname.');
  }
});

// DELETE /:id?versi= discards the draft; PATCH with bukaLagi opens it again.
router.delete('/:id', async (req: AuthRequest, res) => {
  const query = validateBody(DiscardOpnameDraftSchema, req.query, res);
  if (!query) return;
  try {
    const { version, ...draft } = await prisma.$transaction((tx) => discardOpnameDraft(tx, req.params.id as string, query.versi, req.user!.userId));
    return res.json({ message: 'Draf opname dibuang. Hitungannya tetap tersimpan dan bisa dibuka lagi.', ...draft, versi: version });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /stock-opname/drafts/:id', 'Gagal membuang draf opname.');
  }
});

export default router;
