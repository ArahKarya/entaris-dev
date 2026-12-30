/**
 * Stock count drafts: /api/stock-opname/drafts, behind routes/stockOpnameGate.ts: drafts also
 * with 'stock_opname_draft', posting only with 'stock_opname'. Only POST /:id/post moves stock (services/inventory/opnameDraft.ts, opnameDraftPost.ts).
 */
import { Router, type Response } from 'express';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import type { AuthRequest } from '../middleware/auth';
import {
  createOpnameDraft, discardOpnameDraft, listOpnameDrafts, OPNAME_DRAFT_STATUSES, opnameDraftView, updateOpnameDraft, type OpnameDraftStatus,
} from '../services/inventory/opnameDraft';
import { notePostingRefused, OpnameDraftRefusal, postOpnameDraft, recheckOpnameDraft } from '../services/inventory/opnameDraftPost';
import { needsApproval } from '../services/approvalGate';
import { opnameQueued, queueOpnameDraftInTx } from '../services/inventory/opnameApproval';
import { OpnameReasonRequiredError } from '../services/inventory/opnameLimit';
import { BusinessError, handleRouteError } from '../utils/errors';
import { firstString, parseListPaging } from '../utils/listQuery';
import { CreateOpnameDraftSchema, DiscardOpnameDraftSchema, PostOpnameDraftSchema, RecheckOpnameDraftSchema, UpdateOpnameDraftSchema } from '../utils/schemas';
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
    return handleRouteError(res, error, 'GET /stock-opname/drafts', 'Gagal mengambil draft opname.');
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
    return handleRouteError(res, error, 'GET /stock-opname/drafts/:id', 'Gagal mengambil draft opname.');
  }
});

router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateOpnameDraftSchema, req.body, res);
  if (!body) return;
  try {
    return res.status(201).json(await prisma.$transaction((tx) => createOpnameDraft(tx, body, req.user!.userId)));
  } catch (error) {
    return handleRouteError(res, error, 'POST /stock-opname/drafts', 'Gagal menyimpan draft opname.');
  }
});

// PATCH /:id { versi, date?, notes?, items?, hapusItemIds?, bukaLagi?, kembalikanVersi? } answers with the lines in `items` only.
router.patch('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(UpdateOpnameDraftSchema, req.body, res);
  if (!body) return;
  try {
    return res.json(await prisma.$transaction((tx) => updateOpnameDraft(tx, req.params.id as string, body, req.user!.userId)));
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /stock-opname/drafts/:id', 'Gagal menyimpan draft opname.');
  }
});

/** A refusal about lines or versions also lists them. */
function refuse(res: Response, error: unknown, context: string, fallback: string) {
  if (error instanceof OpnameReasonRequiredError) return res.status(error.status).json({ error: error.message, code: error.code, items: error.items });
  if (!(error instanceof OpnameDraftRefusal)) return handleRouteError(res, error, context, fallback);
  return res.status(error.status).json({ error: error.message, code: error.code, ...error.details });
}

// POST /:id/recheck { versi, items: [{ itemId, systemStock }] }: these counts still hold against the new system stock.
router.post('/:id/recheck', async (req: AuthRequest, res) => {
  const body = validateBody(RecheckOpnameDraftSchema, req.body, res);
  if (!body) return;
  try {
    return res.json(await prisma.$transaction((tx) => recheckOpnameDraft(tx, req.params.id as string, body, req.user!.userId)));
  } catch (error) {
    return refuse(res, error, 'POST /stock-opname/drafts/:id/recheck', 'Gagal menyimpan draft opname.');
  }
});

// POST /:id/post { versi } posts that version; 201 with the stock count like POST /stock-opname, and `draft`.
// Without approval.bypass that version is queued (202) and the draft stays open until it is approved.
router.post('/:id/post', async (req: AuthRequest, res) => {
  const body = validateBody(PostOpnameDraftSchema, req.body, res);
  if (!body) return;
  const id = req.params.id as string;
  try {
    if (await needsApproval(req.user!.role)) {
      const request = await prisma.$transaction((tx) => queueOpnameDraftInTx(tx, id, body.versi, req.user!), { timeout: 30_000 });
      return res.status(202).json(await opnameQueued(prisma, request, req.user!));
    }
    return res.status(201).json(await prisma.$transaction((tx) => postOpnameDraft(tx, id, body.versi, req.user!.userId), { timeout: 30_000 }));
  } catch (error) {
    if (error instanceof BusinessError) {
      await notePostingRefused(prisma, id, body.versi, error.message).catch((err) => logger.warn({ err, id }, 'Sebab draf opname gagal diposting tidak tersimpan'));
    }
    return refuse(res, error, 'POST /stock-opname/drafts/:id/post', 'Gagal memposting draft opname.');
  }
});

// DELETE /:id?versi= discards the draft; PATCH with bukaLagi opens it again.
router.delete('/:id', async (req: AuthRequest, res) => {
  const query = validateBody(DiscardOpnameDraftSchema, req.query, res);
  if (!query) return;
  try {
    const { version, ...draft } = await prisma.$transaction((tx) => discardOpnameDraft(tx, req.params.id as string, query.versi, req.user!.userId));
    return res.json({ message: 'Draft opname dibuang. Hitungannya tetap tersimpan dan bisa dibuka lagi.', ...draft, versi: version });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /stock-opname/drafts/:id', 'Gagal membuang draft opname.');
  }
});

export default router;
