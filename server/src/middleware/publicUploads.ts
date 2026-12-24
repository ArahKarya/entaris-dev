import path from 'node:path';
import express, { type RequestHandler } from 'express';

/**
 * The upload folder as /uploads serves it, without login: photos of assets and work orders. `privateDir`
 * holds document and chat attachments; they lie in the same folder but only leave through routes that
 * check rights.
 */
export function publicUploads(root: string, privateDir: string): RequestHandler {
  const serve = express.static(root);
  // Compared without case: on some file systems ATTACHMENTS is the same folder.
  const closed = path.resolve(privateDir).toLowerCase();
  return (req, res, next) => {
    let target: string;
    try {
      target = path.resolve(root, `.${path.sep}${decodeURIComponent(req.path)}`).toLowerCase();
    } catch {
      return res.status(400).end();
    }
    if (target === closed || target.startsWith(closed + path.sep)) return res.status(404).end();
    return serve(req, res, next);
  };
}
