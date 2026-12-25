import { Router } from 'express';
import { searchScopeInToolsets } from '../mcp/toolsetScope';
import type { AuthRequest } from '../middleware/auth';
import { globalSearch } from '../services/globalSearch';
import { can } from '../services/permissionService';
import { handleRouteError } from '../utils/errors';
import { firstString } from '../utils/listQuery';
import { resolveSearchScope } from './searchScope';

const router = Router();

const MIN_QUERY = 2;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;

/** Rows in the whole answer: 1 to MAX_LIMIT, DEFAULT_LIMIT when missing or not a number. */
function parseLimit(value: unknown): number {
  const asked = Math.trunc(Number(firstString(value))) || DEFAULT_LIMIT;
  return Math.min(Math.max(asked, 1), MAX_LIMIT);
}

// GET /api/search?q=xxx&limit=10 → [{ type, id, title, subtitle, url, cancelled }]
router.get('/', async (req: AuthRequest, res) => {
  const q = firstString(req.query.q);
  if (!q || q.length < MIN_QUERY) return res.json([]);

  try {
    const { userId, role } = req.user!;
    // Only search record types the caller may list through their own endpoints.
    const scope = await searchScopeInToolsets(req.user!, await resolveSearchScope((module) => can(role, module, 'view')));
    return res.json(await globalSearch({ userId, role }, scope, q, parseLimit(req.query.limit)));
  } catch (error) {
    return handleRouteError(res, error, 'GET /search', 'Gagal melakukan pencarian.');
  }
});

export default router;
