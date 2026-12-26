/**
 * Compressed answers for the app: JSON/text of /api, and the built client files.
 *
 * Only a complete body handed to `res.end` in one piece is compressed. An answer that streams (AIRA
 * chat) has already sent its headers or a first `write`, so it always passes through untouched, and
 * /mcp is mounted outside /api and never reaches this code.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { logger } from '../lib/logger';

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

/** Below this a compressed answer is hardly smaller than the original. */
const MIN_BYTES = 1024;
const API_GZIP_LEVEL = 5;
const TEXT_TYPE = /^(application\/(json|javascript|manifest\+json|xml)|text\/(?!event-stream)|image\/svg\+xml)/i;

const isCompressible = (req: Request, res: Response): boolean =>
  req.method !== 'HEAD' &&
  res.statusCode !== 204 &&
  res.statusCode !== 206 &&
  res.statusCode !== 304 &&
  !res.getHeader('Content-Encoding') &&
  !/no-transform/i.test(String(res.getHeader('Cache-Control') ?? '')) &&
  TEXT_TYPE.test(String(res.getHeader('Content-Type') ?? ''));

/** gzip for whole /api answers. Mount it before anything else that wraps `res.json` or `res.send`. */
export const compressApi: RequestHandler = (req, res, next) => {
  const end = res.end.bind(res) as (...args: unknown[]) => Response;

  res.end = ((...args: unknown[]): Response => {
    const [chunk, encoding] = args;
    if (res.headersSent || !(typeof chunk === 'string' || Buffer.isBuffer(chunk)) || !isCompressible(req, res)) {
      return end(...args);
    }
    res.vary('Accept-Encoding');
    const body = typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8') : chunk;
    if (body.length < MIN_BYTES || req.acceptsEncodings('gzip') !== 'gzip') return end(...args);

    res.setHeader('Content-Encoding', 'gzip');
    res.removeHeader('Content-Length');
    // Headers go out now: code after res.json() may rely on `headersSent`.
    res.flushHeaders();
    const done = args.find((a) => typeof a === 'function');
    gzipAsync(body, { level: API_GZIP_LEVEL }).then(
      (zipped) => end(zipped, ...(done ? [done] : [])),
      (error: unknown) => {
        logger.error({ err: error, path: req.path }, 'Compressing an answer failed');
        res.destroy();
      },
    );
    return res;
  }) as Response['end'];
  next();
};

type Encoding = 'br' | 'gzip';
/** One file name directly in the client root or in /assets: no way to leave the folder. */
const CLIENT_FILE = /^\/(?:assets\/)?[\w-][\w.-]*\.(js|css|svg|webmanifest)$/;
const TYPES: Record<string, string> = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  webmanifest: 'application/manifest+json',
};
const BROTLI_QUALITY = 9;

const compressFile = (body: Buffer, encoding: Encoding): Promise<Buffer> =>
  encoding === 'br'
    ? brotliAsync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
    : gzipAsync(body, { level: 9 });

/**
 * The built client files, compressed on their first request and then kept in memory (about 2 MB in
 * all). Anything it does not handle goes on to express.static.
 */
export function compressedClientFiles(root: string, cacheControl: (urlPath: string) => string): RequestHandler {
  const kept = new Map<string, { mtimeMs: number; body: Promise<Buffer> }>();

  const load = async (urlPath: string, encoding: Encoding) => {
    const file = path.join(root, urlPath);
    const info = await stat(file);
    if (!info.isFile() || info.size < MIN_BYTES) return null;
    const key = `${encoding}:${urlPath}`;
    const known = kept.get(key);
    const entry = known?.mtimeMs === info.mtimeMs ? known : { mtimeMs: info.mtimeMs, body: readFile(file).then((b) => compressFile(b, encoding)) };
    kept.set(key, entry);
    try {
      return { body: await entry.body, info };
    } catch (error) {
      kept.delete(key);
      throw error;
    }
  };

  const serve = async (req: Request, res: Response, next: NextFunction, type: string, encoding: Encoding) => {
    const found = await load(req.path, encoding).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') logger.warn({ err: error, path: req.path }, 'Client file is sent uncompressed');
      return null;
    });
    if (!found) return next();
    const { body, info } = found;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Encoding', encoding);
    res.setHeader('Last-Modified', info.mtime.toUTCString());
    res.setHeader('ETag', `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`);
    res.setHeader('Cache-Control', cacheControl(req.path));
    return res.send(body);
  };

  return (req, res, next) => {
    const type = TYPES[CLIENT_FILE.exec(req.path)?.[1] ?? ''];
    if (!type || (req.method !== 'GET' && req.method !== 'HEAD') || req.headers.range) return next();
    res.vary('Accept-Encoding');
    // Browsers rank all encodings equally, so the order here decides.
    const encoding = (['br', 'gzip'] as const).find((e) => req.acceptsEncodings(e) === e);
    if (!encoding) return next();
    serve(req, res, next, type, encoding).catch(next);
  };
}
