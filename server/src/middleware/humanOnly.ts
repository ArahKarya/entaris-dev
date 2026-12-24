import type { NextFunction, Response } from 'express';
import { prisma } from '../lib/prisma';
import { HUMAN_ONLY } from '../mcp/constants';
import type { HumanOnlyOption } from '../mcp/toolPolicy';
import { AIRA_SWITCHES, readAiraSwitches } from '../services/airaSwitches';
import type { AuthRequest } from './auth';

/** The guard options could not be read, so an agent's request was refused before anything ran. */
export const AIRA_GUARDS_UNREADABLE = 'AIRA_GUARDS_UNREADABLE';

/**
 * Refuses a request of an agent (`via` = mcp) while `option` is on, so the tool list of
 * mcp/toolPolicy.ts is not the only lock. A person's own session always passes. With `applies` only
 * the requests it matches are covered; it reads the raw body.
 */
export const humanOnlyWhen = (option: HumanOnlyOption, applies: (req: AuthRequest) => boolean = () => true) =>
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (req.user?.via !== 'mcp' || !applies(req)) return next();
    const { on, readable } = await readAiraSwitches(prisma);
    // 409 and not 503: a 5xx of a write means "maybe recorded" to the caller, and nothing ran here.
    if (!readable) return res.status(409).json({ error: 'Tidak dijalankan: pilihan pengaman AIRA sedang tidak terbaca. Coba lagi sebentar.', code: AIRA_GUARDS_UNREADABLE });
    if (!on.has(option)) return next();
    return res.status(403).json({ error: `Admin menyalakan pengaman "${AIRA_SWITCHES[option].name}": ini hanya dilakukan orang di layar Entaris, bukan lewat AIRA.`, code: HUMAN_ONLY });
  };
