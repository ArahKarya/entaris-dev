import type { NextFunction, Response } from 'express';
import { requireAnyPerm, requirePerm, type AuthRequest } from '../middleware/auth';

const counts = requirePerm('stock_opname');
const drafts = requireAnyPerm(['stock_opname', 'stock_opname_draft']);

/** Express matches paths without regard to case or a trailing slash, so the gate reads them the same way. */
const DRAFT_PATH = /^\/drafts(\/|$)/i;
const DRAFT_POSTING = /^\/drafts\/[^/]+\/post\/?$/i;
const DRAFT_FIGURES = /^\/(system-stock|shrinkage)\/?$/i;

/**
 * Gate of /api/stock-opname. A role with only stock_opname_draft fills in drafts and reads the system stock and
 * the normal limit they are checked against; the counts, posting a draft and cancelling need stock_opname.
 */
export function stockOpnameGate(req: AuthRequest, res: Response, next: NextFunction) {
  const forDrafts = DRAFT_FIGURES.test(req.path) || (DRAFT_PATH.test(req.path) && !DRAFT_POSTING.test(req.path));
  return (forDrafts ? drafts : counts)(req, res, next);
}
