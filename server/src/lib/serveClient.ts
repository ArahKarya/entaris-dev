/** Serves the built client: compressed text files, the other files, and index.html for every page address. */
import express, { type Router } from 'express';
import path from 'node:path';
import { compressedClientFiles } from '../middleware/compression';

const NEVER = 'no-store, no-cache, must-revalidate';
const REVALIDATE = 'public, max-age=0';
/** Vite puts a content hash in every name under /assets. */
const FOREVER = 'public, max-age=31536000, immutable';

/** index.html is never cached, so a reload picks up a new build. */
export function clientCacheControl(urlPath: string): string {
  if (urlPath.endsWith('index.html')) return NEVER;
  return urlPath.startsWith('/assets/') ? FOREVER : REVALIDATE;
}

export function serveClient(clientDist: string): Router {
  const router = express.Router();
  router.use(compressedClientFiles(clientDist, clientCacheControl));
  router.use(express.static(clientDist, {
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', clientCacheControl(`/${path.relative(clientDist, filePath).split(path.sep).join('/')}`));
    },
  }));
  // A missing font or script must be a plain 404: index.html with status 200 hides the mistake.
  router.use('/assets', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).type('text/plain').send('Not found');
  });
  router.get('*path', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.setHeader('Cache-Control', NEVER);
    res.sendFile(path.join(clientDist, 'index.html'), (err) => {
      if (err) next(); // no build here: fall through
    });
  });
  return router;
}
