// `/.well-known/*`: Entaris publishes no metadata, so discovery gets a JSON 404 it can read as "none".

import type { Request, Response } from 'express';

export function wellKnownNotFound(_req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(404).json({ error: 'not_found' });
}
