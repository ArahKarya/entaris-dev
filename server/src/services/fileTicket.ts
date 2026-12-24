// Tiket berkas: tautan bertanda tangan berumur pendek yang diberikan tool MCP kepada agen agar agen
// dapat mengambil berkas (PDF dokumen / isi lampiran) atau mengirim satu lampiran tanpa membawa biner
// di JSON-RPC. Tiket unggah (kind 'upload') juga mengikat token MCP, jenis berkas, dan ukurannya.
//
//   tiket = base64url(JSON {v:1, uid, kind, ref, fn, exp, jti}) + '.' + hex(HMAC(secret, <string base64url persis>))
//
// Tiket mengikat PENGGUNA + OBJEK; ACL dicek ULANG saat unduh (bukan hanya saat tiket dibuat).
// Sekali pakai ditegakkan route unduh lewat `jti` (peta in-memory + kedaluwarsa; lihat consumeJti).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const FILE_TICKET_TTL_SEC = 5 * 60;

export type FileTicketKind = 'attachment' | 'document-pdf';

export interface FileTicketPayload {
  v: 1;
  uid: string;
  kind: FileTicketKind;
  /** attachment: id lampiran. document-pdf: `<docType>:<id>[:att]`. */
  ref: string;
  /** nama berkas yang disarankan untuk unduhan. */
  fn: string;
  exp: number;
  jti: string;
}

export interface UploadTicketInput {
  /** The person the agent acts for, and the MCP token it came with. */
  uid: string;
  tokenId: string;
  channel: string | null;
  /** The document: its type (services/attachmentUploadLink.ts) and id. */
  refType: string;
  ref: string;
  fn: string;
  mime: string;
  /** Largest number of bytes the link accepts. */
  max: number;
}

export interface UploadTicketPayload extends UploadTicketInput {
  v: 1;
  kind: 'upload';
  exp: number;
  jti: string;
}

const sign = (secret: string, b64: string): string => createHmac('sha256', secret).update(b64).digest('hex');

export function fileTicketSecret(env: NodeJS.ProcessEnv = process.env): string {
  const s = env.MCP_SECRET_KEY || env.JWT_SECRET;
  if (!s) throw new Error('MCP_SECRET_KEY atau JWT_SECRET harus diatur untuk menandatangani tiket unduh.');
  // Domain separation: kunci tiket unduh tidak sama dengan kunci lain yang diturunkan dari rahasia yang sama.
  return createHmac('sha256', s).update('entaris-file-ticket-v1').digest('hex');
}

export function signFileTicket(
  secret: string,
  input: { uid: string; kind: FileTicketKind; ref: string; fn: string },
  nowSec: number = Math.floor(Date.now() / 1000),
  ttlSec: number = FILE_TICKET_TTL_SEC,
): string {
  return seal(secret, { v: 1, uid: input.uid, kind: input.kind, ref: input.ref, fn: input.fn, exp: nowSec + ttlSec, jti: newJti() });
}

export function signUploadTicket(secret: string, input: UploadTicketInput, nowSec: number = Math.floor(Date.now() / 1000)): string {
  const { uid, tokenId, channel, refType, ref, fn, mime, max } = input;
  return seal(secret, { v: 1, kind: 'upload', uid, tokenId, channel, refType, ref, fn, mime, max, exp: nowSec + FILE_TICKET_TTL_SEC, jti: newJti() });
}

const newJti = (): string => randomBytes(12).toString('base64url');

function seal(secret: string, payload: FileTicketPayload | UploadTicketPayload): string {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${b64}.${sign(secret, b64)}`;
}

/** Payload of a ticket whose signature is right; its kind and expiry are not judged yet. */
function unseal(secret: string, ticket: string): unknown {
  const [b64, sig, extra] = ticket.split('.');
  if (!b64 || !sig || extra !== undefined) return null;
  const expected = Buffer.from(sign(secret, b64), 'hex');
  const given = Buffer.from(sig, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    return JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function verifyFileTicket(
  secret: string,
  ticket: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): FileTicketPayload | null {
  const p = unseal(secret, ticket) as FileTicketPayload | null;
  if (
    !p ||
    p.v !== 1 ||
    typeof p.uid !== 'string' ||
    (p.kind !== 'attachment' && p.kind !== 'document-pdf') ||
    typeof p.ref !== 'string' ||
    typeof p.fn !== 'string' ||
    typeof p.jti !== 'string' ||
    typeof p.exp !== 'number' ||
    p.exp < nowSec
  ) {
    return null;
  }
  return p;
}

/** An upload ticket that is still valid; a download ticket is none. */
export function verifyUploadTicket(secret: string, ticket: string, nowSec: number = Math.floor(Date.now() / 1000)): UploadTicketPayload | null {
  const p = unseal(secret, ticket) as UploadTicketPayload | null;
  if (!p || p.v !== 1 || p.kind !== 'upload' || typeof p.exp !== 'number' || p.exp < nowSec) return null;
  return [p.uid, p.tokenId, p.refType, p.ref, p.fn, p.mime, p.jti].every((v) => typeof v === 'string') && typeof p.max === 'number' ? p : null;
}

// ── Sekali pakai ────────────────────────────────────────────────────────────────
// Tiket hidup 5 menit dan hanya mengizinkan unduh milik pemilik; peta in-memory cukup untuk
// satu proses (app berjalan satu instance per tenant). Setelah restart tiket lama tetap
// kedaluwarsa dalam ≤5 menit, jadi jendela pemakaian ulang sangat kecil.
const usedJti = new Map<string, number>();

/** true jika jti belum pernah dipakai (dan menandainya). Entri kedaluwarsa dibersihkan. */
export function consumeJti(jti: string, exp: number, nowSec: number = Math.floor(Date.now() / 1000)): boolean {
  for (const [k, e] of usedJti) if (e < nowSec) usedJti.delete(k);
  if (usedJti.has(jti)) return false;
  usedJti.set(jti, exp);
  return true;
}

/** Nothing came of the upload that claimed this ticket: the same link may be tried again. */
export function releaseJti(jti: string): void {
  usedJti.delete(jti);
}

export function resetUsedJtiForTests(): void {
  usedJti.clear();
}

/** Alamat contoh yang dulu terisi di .env.docker.example dan bisa ikut tersalin ke `.env`; domainnya bukan milik perusahaan. */
const EXAMPLE_BASE_URL = /^(https?:\/\/)?([^/]+\.)?yourdomain\.com(?=[:/]|$)/i;

/** Alamat dasar yang terisi, tanpa garis miring akhir; kosong bila belum diisi atau masih alamat contoh. */
function configuredBaseUrl(value: string | undefined): string {
  const base = value?.trim() ?? '';
  return EXAMPLE_BASE_URL.test(base) ? '' : base.replace(/\/+$/, '');
}

/**
 * URL absolut sebuah tiket dari `PUBLIC_BASE_URL`, atau `APP_BASE_URL` bila kosong (compose mengirim string
 * kosong untuk nama yang tidak diisi). Tanpa keduanya: path relatif dan tool menyertakan peringatan.
 */
function ticketUrl(route: 'dl' | 'ul', ticket: string, env: NodeJS.ProcessEnv): { url: string; absolute: boolean } {
  const base = configuredBaseUrl(env.PUBLIC_BASE_URL) || configuredBaseUrl(env.APP_BASE_URL);
  const path = `/api/files/${route}/${ticket}`;
  return base ? { url: `${base}${path}`, absolute: true } : { url: path, absolute: false };
}

export const buildDownloadUrl = (ticket: string, env: NodeJS.ProcessEnv = process.env) => ticketUrl('dl', ticket, env);
export const buildUploadUrl = (ticket: string, env: NodeJS.ProcessEnv = process.env) => ticketUrl('ul', ticket, env);
