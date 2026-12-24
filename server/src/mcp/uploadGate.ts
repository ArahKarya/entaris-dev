// What /mcp checks on every call, for a file that arrives on an upload link instead (routes/files.ts): the
// link was made up to five minutes ago, and its route has no token, session or kill switch of its own.

import type { McpToken } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asHeld } from '../services/airaRestoreHold';
import { isAiraOn } from '../services/airaKillSwitch';
import { resolveCloudActor, resolvePerson } from './context';
import { currentConnection } from './oauth/access';
import { OAUTH_TOKEN_KIND } from './oauth/constants';
import { tokenRefusal } from './tokenService';
import { decideCall, loadActiveTools, type ActorForAccess } from './toolAccess';

export const UPLOAD_LINK_TOOL = 'att_upload_link';

export type UploaderCheck =
  | { ok: true; role: string; tokenName: string }
  | { ok: false; status: 403 | 503; error: string };

const refuse = (error: string, status: 403 | 503 = 403): UploaderCheck => ({ ok: false, status, error });

const TOKEN_ENDED = 'Token AIRA yang membuat tautan ini sudah dicabut atau kedaluwarsa. Berkas tidak disimpan.';

/** The person as /mcp would let them act now: with an ordinary token, or through the connection of a cloud client. */
async function uploaderActor(userId: string, token: McpToken): Promise<{ ok: true; actor: ActorForAccess & { id: string; role: string } } | { ok: false; message: string }> {
  if (token.tokenKind !== OAUTH_TOKEN_KIND) {
    const found = await resolvePerson(userId, token);
    return found.ok ? { ok: true, actor: { ...found.person, groupFloor: false } } : found;
  }
  const connection = await currentConnection(token.id);
  if (connection?.userId !== userId) return { ok: false, message: TOKEN_ENDED };
  const found = await resolveCloudActor(connection, token, false);
  if (!found.ok) return found;
  return found.actor ? { ok: true, actor: found.actor } : { ok: false, message: TOKEN_ENDED };
}

export interface Uploader {
  userId: string;
  tokenId: string;
  /** The tool that attaches to this kind of document without a link. Its settings and token limits hold for the link too. */
  standsFor: 'att_upload' | 'payreq_attachment_add';
}

/** Whether the agent may upload through a link now: kill switch, token, AIRA access, level, and both tools. */
export async function checkUploader({ userId, tokenId, standsFor }: Uploader): Promise<UploaderCheck> {
  if (!(await isAiraOn())) return refuse('AIRA sedang dimatikan oleh Admin. Berkas tidak disimpan.', 503);
  const found = await prisma.mcpToken.findUnique({ where: { id: tokenId } });
  const token = found && asHeld(found);
  if (!token || tokenRefusal(token)) return refuse(TOKEN_ENDED);
  const uploader = await uploaderActor(userId, token);
  if (!uploader.ok) return refuse(uploader.message);
  const { actor } = uploader;
  const tools = await loadActiveTools();
  for (const name of [UPLOAD_LINK_TOOL, standsFor]) {
    const entry = tools.find((e) => e.tool.name === name);
    const verdict = entry && (await decideCall(entry, actor, {}));
    if (verdict?.decision === 'retry') return refuse('Pilihan pengaman AIRA sedang tidak terbaca. Coba lagi sebentar.', 503);
    // Also when the Admin made the tool wait for approval after the link was made.
    if (verdict?.decision === 'execute') continue;
    return refuse(name === UPLOAD_LINK_TOOL
      ? 'Pengguna ini tidak lagi boleh mengunggah berkas lewat AIRA. Berkas tidak disimpan.'
      : `Tautan unggah mengikuti setelan Admin untuk tool ${name}, yang dimatikan, wajib disetujui, atau di luar batas token ini. Berkas tidak disimpan. Minta pengguna mengunggahnya di layar Entaris.`);
  }
  return { ok: true, role: actor.role, tokenName: token.name };
}
