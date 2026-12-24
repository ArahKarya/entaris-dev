// What /mcp checks on every call, for a file that arrives on an upload link instead (routes/files.ts): the
// link was made up to five minutes ago, and its route has no token, session or kill switch of its own.

import { prisma } from '../lib/prisma';
import { loadRegisteredUser, toActor } from './context';
import { tokenStatus } from './tokenService';
import { decideCall, loadActiveTools } from './toolAccess';

export const UPLOAD_LINK_TOOL = 'att_upload_link';

export type UploaderCheck =
  | { ok: true; role: string; tokenName: string }
  | { ok: false; status: 403 | 503; error: string };

const refuse = (error: string, status: 403 | 503 = 403): UploaderCheck => ({ ok: false, status, error });

/** Whether the agent behind the link may still upload now: kill switch, token, AIRA access, level, tool. */
export async function checkUploader(userId: string, tokenId: string): Promise<UploaderCheck> {
  const setting = await prisma.aiSetting.findFirst({ select: { agenticEnabled: true } });
  if (!setting?.agenticEnabled) return refuse('AIRA sedang dimatikan oleh Admin. Berkas tidak disimpan.', 503);
  const token = await prisma.mcpToken.findUnique({ where: { id: tokenId } });
  if (!token || tokenStatus(token) !== 'active') return refuse('Token AIRA yang membuat tautan ini sudah dicabut atau kedaluwarsa. Berkas tidak disimpan.');
  const person = await loadRegisteredUser(userId, token);
  if (!person.ok) return refuse(person.message);
  const entry = (await loadActiveTools()).find((e) => e.tool.name === UPLOAD_LINK_TOOL);
  const verdict = entry && (await decideCall(entry, { ...toActor(person.user, token), groupFloor: false }, {}));
  if (verdict?.decision === 'retry') return refuse('Pilihan pengaman AIRA sedang tidak terbaca. Coba lagi sebentar.', 503);
  // `queue`: an Admin made the tool wait for approval, and a link only exists once that was given.
  if (!verdict || verdict.decision === 'deny') return refuse('Pengguna ini tidak lagi boleh mengunggah berkas lewat AIRA. Berkas tidak disimpan.');
  return { ok: true, role: person.user.role, tokenName: token.name };
}
