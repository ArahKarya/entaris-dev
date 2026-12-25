// Jenis Pengajuan Pembayaran (master data) — /api/payment-request-types.
// Mounted with requireWrite('settings'): GET is open to every logged-in user
// (the request form needs it), writes need settings edit.
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import type { AuthRequest } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { BusinessError, handleRouteError } from '../utils/errors';
import { PaymentRequestTypeSchema, UpdatePaymentRequestTypeSchema } from '../utils/schemas';
import { mayReadFigures } from '../services/agentFigures';
import { isAdvanceKind } from '../services/paymentRequestRules';
import { TYPE_DEFAULT_ACCOUNT_LABEL, assertDetailAccount, assertTypeDefaultAccount } from '../services/paymentRequestService';

const router = Router();

const INCLUDE = { defaultExpenseAccount: { select: { id: true, accountNumber: true, name: true } } } as const;

/**
 * The default account must be one a request line may be posted to. A type being switched off is only
 * checked for a detail account: no new request uses it, and its old default must not keep it active.
 */
async function assertDefaultAccount(type: { defaultExpenseAccountId?: string | null; isActive: boolean }) {
  if (!type.defaultExpenseAccountId) return;
  if (type.isActive) await assertTypeDefaultAccount(prisma, type.defaultExpenseAccountId);
  else await assertDetailAccount(prisma, type.defaultExpenseAccountId, TYPE_DEFAULT_ACCOUNT_LABEL);
}

/** Error code: an advance type saved without a settlement. */
export const ADVANCE_TYPE_NEEDS_SETTLEMENT = 'ADVANCE_TYPE_NEEDS_SETTLEMENT';

/** An advance type always requires a settlement, the only way its advances are cleared; other kinds as sent, default off. */
function settlementFlag(type: { kind: string; requiresSettlement?: boolean }): boolean {
  if (!isAdvanceKind(type.kind)) return type.requiresSettlement ?? false;
  if (type.requiresSettlement === false) {
    throw new BusinessError('Jenis uang muka dan perjalanan dinas selalu wajib dipertanggungjawabkan.', ADVANCE_TYPE_NEEDS_SETTLEMENT);
  }
  return true;
}

// GET / — active types (form); ?all=1 also returns inactive ones (settings).
router.get('/', async (req: AuthRequest, res) => {
  try {
    const all = req.query.all === '1' || req.query.all === 'true';
    const types = await prisma.paymentRequestType.findMany({
      where: all ? {} : { isActive: true },
      // The number of requests is for the settings screen; an agent without that right does not get it.
      include: { ...INCLUDE, ...((await mayReadFigures(req.user, ['settings'])) ? { _count: { select: { requests: true } } } : {}) },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return res.json(types);
  } catch (error) {
    return handleRouteError(res, error, 'GET /payment-request-types', 'Gagal mengambil jenis pengajuan.');
  }
});

router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(PaymentRequestTypeSchema, req.body, res);
  if (!body) return;
  try {
    const requiresSettlement = settlementFlag(body);
    await assertDefaultAccount(body);
    const exists = await prisma.paymentRequestType.findUnique({ where: { code: body.code } });
    if (exists) return res.status(400).json({ error: 'Kode jenis pengajuan sudah dipakai.' });
    const type = await prisma.paymentRequestType.create({
      data: { ...body, requiresSettlement, description: body.description || null, defaultExpenseAccountId: body.defaultExpenseAccountId ?? null },
      include: INCLUDE,
    });
    return res.status(201).json(type);
  } catch (error) {
    return handleRouteError(res, error, 'POST /payment-request-types', 'Gagal menyimpan jenis pengajuan.');
  }
});

// PUT /:id: a field that is not sent keeps its value; null clears the description or the default account.
router.put('/:id', async (req: AuthRequest, res) => {
  const body = validateBody(UpdatePaymentRequestTypeSchema, req.body, res);
  if (!body) return;
  try {
    const id = req.params.id as string;
    const stored = await prisma.paymentRequestType.findUniqueOrThrow({ where: { id } });
    // A stored false is not a refusal: a type that becomes an advance type gets the flag.
    const requiresSettlement = settlementFlag({
      kind: body.kind,
      requiresSettlement: body.requiresSettlement ?? (isAdvanceKind(body.kind) ? undefined : stored.requiresSettlement),
    });
    await assertDefaultAccount({
      defaultExpenseAccountId: body.defaultExpenseAccountId === undefined ? stored.defaultExpenseAccountId : body.defaultExpenseAccountId,
      isActive: body.isActive ?? stored.isActive,
    });
    const dup = await prisma.paymentRequestType.findFirst({ where: { code: body.code, NOT: { id } } });
    if (dup) return res.status(400).json({ error: 'Kode jenis pengajuan sudah dipakai.' });
    const type = await prisma.paymentRequestType.update({
      where: { id },
      data: { ...body, requiresSettlement, description: body.description === undefined ? undefined : body.description || null },
      include: INCLUDE,
    });
    return res.json(type);
  } catch (error) {
    return handleRouteError(res, error, 'PUT /payment-request-types/:id', 'Gagal menyimpan jenis pengajuan.');
  }
});

// DELETE /:id — only unused types; used ones should be deactivated instead.
router.delete('/:id', async (req: AuthRequest, res) => {
  try {
    const id = req.params.id as string;
    const used = await prisma.paymentRequest.count({ where: { typeId: id } });
    if (used > 0) {
      return res.status(400).json({ error: `Jenis ini sudah dipakai ${used} pengajuan. Nonaktifkan saja agar riwayat tetap utuh.` });
    }
    await prisma.paymentRequestType.delete({ where: { id } });
    return res.json({ ok: true });
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /payment-request-types/:id', 'Gagal menghapus jenis pengajuan.');
  }
});

export default router;
