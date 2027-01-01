import { Router, type Response } from 'express';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import type { AuthRequest } from '../middleware/auth';
import {
  REPAIR_APPROVAL_NOT_FOUND, approveRepairRequest, confirmUpgradeRepair, getRepairApproval, listRepairApprovals, rejectRepairRequest, revokeRepairApproval,
  type ApprovalDecision,
} from '../services/repair/repairApprovalRequests';
import { requireSuperAdmin } from '../services/superAdminGuard';
import { withReadableSummary } from '../services/repairApprovalSummary';
import { requestLanguage } from '../middleware/responseLanguage';
import { BusinessError, handleRouteError } from '../utils/errors';
import { firstString, parseListPaging } from '../utils/listQuery';
import { validateBody } from '../utils/validate';

// Mounted by auditRepairRuns.ts under /api/audit-logs/repair-runs/approvals, behind its requirePerm('audit').
// A decision is a Super Admin's own: never an agent's, and never another role's.
const router = Router();

const Note = z.string().trim().max(500, 'Catatan maksimal 500 karakter.');
const ApproveSchema = z.object({
  memoNumber: z.string({ error: 'Nomor memo wajib diisi.' }).trim().min(1, 'Nomor memo wajib diisi.').max(100, 'Nomor memo maksimal 100 karakter.'),
  note: Note.optional(),
});
const ReasonSchema = z.object({ note: Note.min(1, 'Alasan wajib diisi.') });
const ConfirmSchema = z.object({ note: Note.optional() });

const superAdminOnly = requireSuperAdmin('Hanya Super Admin sendiri yang dapat memutuskan perbaikan data.');

/** Runs one decision in a transaction and answers with the request as the screen shows it. */
async function decide(req: AuthRequest, res: Response, step: string, decision: (tx: Prisma.TransactionClient, input: ApprovalDecision) => Promise<unknown>) {
  const id = String(req.params.id);
  try {
    const actor = { userId: req.user!.userId, via: req.user!.via };
    const view = await prisma.$transaction(async (tx) => {
      await decision(tx, { id, actor });
      return getRepairApproval(tx, id);
    });
    return res.json(view && withReadableSummary(view, requestLanguage(req)));
  } catch (error) {
    return handleRouteError(res, error, `POST /audit-logs/repair-runs/approvals/:id/${step}`, 'Gagal menyimpan keputusan perbaikan data.');
  }
}

// GET /api/audit-logs/repair-runs/approvals?page&limit&status=open: requests to approve a repair, newest first
router.get('/', async (req, res) => {
  try {
    const { page, limit, skip } = parseListPaging(req.query, { defaultLimit: 25, maxLimit: 200 });
    const { data, total } = await listRepairApprovals(prisma, { skip, take: limit, open: firstString(req.query.status) === 'open' });
    const lang = requestLanguage(req);
    return res.json({ data: data.map((row) => withReadableSummary(row, lang)), total, page, limit });
  } catch (error) {
    return handleRouteError(res, error, 'GET /audit-logs/repair-runs/approvals', 'Gagal mengambil persetujuan perbaikan data.');
  }
});

// GET /api/audit-logs/repair-runs/approvals/:id: one request with its rows, decisions and effect per account
router.get('/:id', async (req, res) => {
  try {
    const view = await getRepairApproval(prisma, String(req.params.id));
    if (!view) throw new BusinessError('Permintaan persetujuan perbaikan data tidak ditemukan.', REPAIR_APPROVAL_NOT_FOUND, 404);
    return res.json(withReadableSummary(view, requestLanguage(req)));
  } catch (error) {
    return handleRouteError(res, error, 'GET /audit-logs/repair-runs/approvals/:id', 'Gagal mengambil persetujuan perbaikan data.');
  }
});

router.post('/:id/approve', superAdminOnly, async (req: AuthRequest, res) => {
  const body = validateBody(ApproveSchema, req.body ?? {}, res);
  if (!body) return;
  return decide(req, res, 'approve', (tx, input) => approveRepairRequest(tx, { ...input, ...body }));
});

router.post('/:id/reject', superAdminOnly, async (req: AuthRequest, res) => {
  const body = validateBody(ReasonSchema, req.body ?? {}, res);
  if (!body) return;
  return decide(req, res, 'reject', (tx, input) => rejectRepairRequest(tx, { ...input, ...body }));
});

router.post('/:id/revoke', superAdminOnly, async (req: AuthRequest, res) => {
  const body = validateBody(ReasonSchema, req.body ?? {}, res);
  if (!body) return;
  return decide(req, res, 'revoke', (tx, input) => revokeRepairApproval(tx, { ...input, ...body }));
});

// A repair of the upgrade itself, shown as "Perlu dikonfirmasi".
router.post('/:id/confirm', superAdminOnly, async (req: AuthRequest, res) => {
  const body = validateBody(ConfirmSchema, req.body ?? {}, res);
  if (!body) return;
  return decide(req, res, 'confirm', (tx, input) => confirmUpgradeRepair(tx, { ...input, ...body }));
});

export default router;
