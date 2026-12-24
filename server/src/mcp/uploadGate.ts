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

export interface Uploader {
  userId: string;
  tokenId: string;
  /** The tool that attaches to this kind of document without a link. Its settings and token limits hold for the link too. */
  standsFor: 'att_upload' | 'payreq_attachment_add';
  /** The approved request the link came from, if any. */
  approvalId: string | null;
}

/** Whether the agent may upload through a link now: kill switch, token, AIRA access, level, and both tools. */
export async function checkUploader({ userId, tokenId, standsFor, approvalId }: Uploader): Promise<UploaderCheck> {
  const setting = await prisma.aiSetting.findFirst({ select: { agenticEnabled: true } });
  if (!setting?.agenticEnabled) return refuse('AIRA sedang dimatikan oleh Admin. Berkas tidak disimpan.', 503);
  const token = await prisma.mcpToken.findUnique({ where: { id: tokenId } });
  if (!token || tokenStatus(token) !== 'active') return refuse('Token AIRA yang membuat tautan ini sudah dicabut atau kedaluwarsa. Berkas tidak disimpan.');
  const person = await loadRegisteredUser(userId, token);
  if (!person.ok) return refuse(person.message);
  const actor = { ...toActor(person.user, token), groupFloor: false };
  const tools = await loadActiveTools();
  for (const name of [UPLOAD_LINK_TOOL, standsFor]) {
    const entry = tools.find((e) => e.tool.name === name);
    const verdict = entry && (await decideCall(entry, actor, {}));
    if (verdict?.decision === 'retry') return refuse('Pilihan pengaman AIRA sedang tidak terbaca. Coba lagi sebentar.', 503);
    // An approved request is the only way past a tool that waits: also when the Admin set it so after the link was made.
    if (verdict?.decision === 'execute' || (verdict?.decision === 'queue' && approvalId)) continue;
    return refuse(name === UPLOAD_LINK_TOOL
      ? 'Pengguna ini tidak lagi boleh mengunggah berkas lewat AIRA. Berkas tidak disimpan.'
      : `Tautan unggah mengikuti setelan Admin untuk tool ${name}, yang dimatikan, wajib disetujui, atau di luar batas token ini. Berkas tidak disimpan. Minta pengguna mengunggahnya di layar Entaris.`);
  }
  return { ok: true, role: person.user.role, tokenName: token.name };
}
