// Tokens whose limits a restore could not write back, because the backup is older than those limits
// (services/airaRestore.ts). At the next start their columns come back empty, which means "for everybody",
// so such a token is refused until a super-admin confirms it (mcp/tokenService.confirmHeldToken), and then
// gets the limits it had. A file next to the backups remembers them over restarts. The restore also ends
// the expiry of their rows, so a lost file or a copy of the database leaves them refused too.

import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { logger } from '../lib/logger';

const date = z.coerce.date().nullable();
const Held = z.object({
  id: z.string(), expiresAt: date, defaultActorUserId: z.string().nullable(), tokenKind: z.string().nullable(), maxTier: z.string().nullable(), allUsers: z.boolean(), allowPrivileged: z.boolean(),
  allowedUserIds: z.array(z.string()), confirmedUserIds: z.array(z.string()), allowedToolsets: z.array(z.string()),
});
/** A held token and the limits it had before the restore. */
export type HeldToken = z.infer<typeof Held>;

const FILE = 'aira-tokens-held.json';

let held: { tokens: readonly HeldToken[]; file: string } | null = null;

function save(tokens: readonly HeldToken[], file: string): void {
  if (tokens.length === 0) return fs.rmSync(file, { force: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(tokens), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** The limits of a held token, or undefined when it is not held. */
export const heldToken = (id: string): HeldToken | undefined => held?.tokens.find((t) => t.id === id);
export const heldTokenIds = (): string[] => (held?.tokens ?? []).map((t) => t.id);

/** Holds these too; one that is held already keeps the limits it is held with. Throws when the file cannot be written. */
export function holdTokens(tokens: readonly HeldToken[], dir: string): void {
  const known = held?.tokens ?? [];
  const next = [...known, ...tokens.filter((t) => !known.some((k) => k.id === t.id)).map((t) => Held.parse(t))];
  if (next.length === known.length) return;
  const file = path.join(dir, FILE);
  save(next, file);
  held = { tokens: next, file };
}

/** A super-admin confirmed the token, or it was revoked. */
export function releaseHeldToken(id: string): void {
  if (!held || !heldToken(id)) return;
  held = { ...held, tokens: held.tokens.filter((t) => t.id !== id) };
  try {
    save(held.tokens, held.file);
  } catch (err) {
    logger.error({ err, file: held.file }, 'AIRA: berkas token yang ditahan tidak bisa diperbarui; token ini ditahan lagi sesudah aplikasi dimulai ulang');
  }
}

/** At startup. An unreadable file holds nothing, but the rows of its tokens have expired. */
export function resumeHeldTokens(dir: string): void {
  const file = path.join(dir, FILE);
  if (!fs.existsSync(file)) return;
  try {
    held = { tokens: z.array(Held).parse(JSON.parse(fs.readFileSync(file, 'utf8'))), file };
  } catch (err) {
    logger.error({ err, file }, 'AIRA: berkas token yang ditahan tidak terbaca; token itu tetap ditolak sebagai kedaluwarsa, buat token baru');
  }
}
