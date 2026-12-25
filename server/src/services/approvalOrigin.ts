// Where an approval request comes from (plan step 13 §2.2). The columns are filled from the session
// that sent its content (the verified JWT; the internal one of an agent call is made by mcp/execute.ts),
// never from the request body. Every approvalRequest.create and the resubmit take them from
// requestOriginInTx, which is also where the option batas_pending is enforced, so no creator skips either.

import type { ApprovalRequest, Prisma } from '@prisma/client';
import { AI_TOOL_DOC_PREFIX, isAiToolDocumentType } from '../mcp/constants';
import { AIRA_GUARDS_UNREADABLE, AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_SWITCHES, readAiraSwitches } from './airaSwitches';
import type { TokenPayload } from '../utils/auth';
import { BusinessError } from '../utils/errors';

type Tx = Prisma.TransactionClient;

/** The session a request is made in: `req.user`. */
export type RequestSession = TokenPayload;
export type RequestOrigin = Pick<ApprovalRequest, 'via' | 'mcpTokenId' | 'mcpTool' | 'channel' | 'ref' | 'scheduledBy'>;

/** With the option batas_pending on, how many requests of one person may wait at once. */
export const PENDING_LIMIT = 20;
/** The person already has PENDING_LIMIT requests waiting that came through AIRA (409, nothing was made). */
export const AIRA_PENDING_LIMIT = 'AIRA_PENDING_LIMIT';

/** An ai_tool request always comes from an agent, also one made before the origin was recorded. */
export const isFromAgent = (r: Pick<ApprovalRequest, 'via' | 'documentType'>): boolean => r.via === 'mcp' || isAiToolDocumentType(r.documentType);
/** The same, as a filter. */
export const FROM_AGENT = [{ via: 'mcp' }, { documentType: { startsWith: AI_TOOL_DOC_PREFIX } }] satisfies Prisma.ApprovalRequestWhereInput[];

/** Added after the requester's name in the notification of a document. */
export const viaAiraNote = (session: Pick<RequestSession, 'via'> | undefined): string => (session?.via === 'mcp' ? ' (diajukan lewat AIRA)' : '');

/** Another person made the schedule this request, draft or token belongs to (409). */
export const SCHEDULE_OTHER_MAKER = 'SCHEDULE_OTHER_MAKER';

/** Who made the schedule a call came from, by its token; null for every other session. */
export async function scheduleMaker(db: Pick<Tx, 'mcpToken'>, session: RequestSession | undefined): Promise<string | null> {
  if (session?.via !== 'mcp' || !session.mcpTokenId) return null;
  const token = await db.mcpToken.findUnique({ where: { id: session.mcpTokenId }, select: { tokenKind: true, createdById: true } });
  return token?.tokenKind === 'jadwal' ? token.createdById : null;
}

/**
 * For what only its own maker may change or submit again. All schedules act as one service account, so
 * that account being the maker is not enough: `scheduledBy` would become the maker of the later
 * schedule, and the first one could approve their own content.
 */
export async function assertSameScheduleMaker(db: Pick<Tx, 'mcpToken'>, session: RequestSession | undefined, scheduledBy: string | null): Promise<void> {
  if ((await scheduleMaker(db, session)) === scheduledBy) return;
  throw new BusinessError('Ini dibuat jadwal milik orang lain, jadi hanya jadwal buatan orang itu yang bisa mengubah atau mengajukannya. Jangan membuat salinannya; beri tahu pembuat jadwalnya.', SCHEDULE_OTHER_MAKER, 409);
}

/** Pending requests somebody can still act on: one whose time to press has passed waits for nobody (confirm_mode, mcp/ownConfirm.ts). */
export const stillWaiting = (now: Date) => ({ status: 'Pending', AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }] }) satisfies Prisma.ApprovalRequestWhereInput;

async function assertRoomForRequest(tx: Tx, requestedBy: string, now: Date): Promise<void> {
  const { on, readable } = await readAiraSwitches(tx);
  if (!readable) throw new BusinessError(AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_GUARDS_UNREADABLE, 409);
  if (!on.has('batas_pending')) return;
  // Two requests at once take turns; the count is a statement of its own, so it sees the first one.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aira_batas_pending'), hashtext(${requestedBy}))`;
  const waiting = await tx.approvalRequest.count({ where: { ...stillWaiting(now), requestedBy, OR: FROM_AGENT } });
  if (waiting < PENDING_LIMIT) return;
  throw new BusinessError(
    `Tidak diajukan: Admin menyalakan pengaman "${AIRA_SWITCHES.batas_pending.name}", dan ${waiting} permintaan lewat AIRA masih menunggu keputusan. Ajukan lagi sesudah ada yang diputus di menu Persetujuan.`,
    AIRA_PENDING_LIMIT, 409,
  );
}

/**
 * Origin columns of a request made or resubmitted for `requestedBy` in `session`. A request it takes the
 * place of (`mcpReplaces`) is closed first, in the same transaction: never two waiting, never none.
 * Throws AIRA_PENDING_LIMIT (409), and what closeReplacedInTx throws.
 */
export async function requestOriginInTx(tx: Tx, session: RequestSession | undefined, requestedBy: string, now = new Date()): Promise<RequestOrigin> {
  if (session?.via === 'mcp' && session.mcpReplaces) {
    const { closeReplacedInTx } = await import('./approvalWithdraw');
    await closeReplacedInTx(tx, session, session.mcpReplaces);
  }
  // A call approved by a person that asks for its document's own approval replaces the request it came from.
  if (session?.via === 'mcp' && !session.mcpApprovalId) await assertRoomForRequest(tx, requestedBy, now);
  return {
    via: session?.via ?? null,
    mcpTokenId: session?.mcpTokenId ?? null,
    mcpTool: session?.mcpTool ?? null,
    channel: session?.mcpChannel ?? null,
    ref: session?.mcpRef ?? null,
    scheduledBy: await scheduleMaker(tx, session),
  };
}
