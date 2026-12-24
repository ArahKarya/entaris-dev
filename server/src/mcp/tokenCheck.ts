// "Test the connection" of one token for one person (Settings > AIRA (MCP)): what /mcp would answer a
// call for them now, through the functions of a real call in the order of its gates (mcp/router.ts).
// Only reads: no call history, no nonce, no last use. The raw token is not stored, so this says nothing
// about the token an engine has; nor does it try a signature.

import { prisma } from '../lib/prisma';
import { isAiraOn } from '../services/airaKillSwitch';
import { asHeld } from '../services/airaRestoreHold';
import { readAiraSwitches } from '../services/airaSwitches';
import { buildDownloadUrl } from '../services/fileTicket';
import { checkHealth, type EngineHealth } from '../services/chat/engineClient';
import { businessDayOf, businessToday, daysBetween } from '../utils/businessDate';
import { resolvePerson, type ActorContext } from './context';
import { effectiveUserTier, type EffectiveTier } from './policy';
import { mayActUnsigned } from './tokenLimits';
import { getSigningSecret, tokenRefusal, tokenStatus, type McpTokenStatus } from './tokenService';
import { allowedToolsFor } from './toolAccess';

/** HTTP status and code the caller of /mcp gets. */
export interface CallRefusal { status: number; code: string }

export interface TokenCheck {
  /** The first gate that refuses the call; null: it is served. */
  refusal: CallRefusal | null;
  token: { status: McpTokenStatus; expiresAt: Date | null; /** Whole business days left, 0 = today. */ daysLeft: number | null };
  serviceEnabled: boolean;
  /** A call for this person has to be signed. */
  mustSign: boolean;
  /** false: the signing secret cannot be decrypted (the server key changed), so every signed call fails. */
  secretReadable: boolean;
  person: { refusal: CallRefusal | null; fullName: string | null };
  /** null while the token does not act for the person. */
  level: { own: string; token: string | null; effective: EffectiveTier } | null;
  tools: { total: number; read: number; direct: number; approval: number } | null;
  /** false: the guard options cannot be read, so every write call is answered "try again" (toolAccess.decideCall); only `tools.read` can be used. */
  guardsReadable: boolean;
  /** Where download links for the agent point; null: only a relative path. */
  linkBase: string | null;
  engine: EngineHealth;
}

const isSecretReadable = (token: Parameters<typeof getSigningSecret>[0]): boolean => {
  try {
    return getSigningSecret(token).length > 0;
  } catch {
    return false;
  }
};

function linkBase(): string | null {
  const { url, absolute } = buildDownloadUrl('');
  return absolute ? url.slice(0, url.indexOf('/api/files/')) : null;
}

async function toolCounts(actor: ActorContext): Promise<TokenCheck['tools']> {
  const tools = await allowedToolsFor(actor);
  const read = tools.filter((e) => e.tool.risk === 'read').length;
  const approval = tools.filter((e) => e.decision === 'queue').length;
  return { total: tools.length, read, approval, direct: tools.length - read - approval };
}

/** null: there is no such token. */
export async function checkToken(tokenId: string, userId: string, now: Date = new Date()): Promise<TokenCheck | null> {
  const found = await prisma.mcpToken.findUnique({ where: { id: tokenId } });
  if (!found) return null;
  const token = asHeld(found);
  const [airaOn, who, user, engine, guards] = await Promise.all([
    isAiraOn(),
    resolvePerson(userId, token),
    prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } }),
    checkHealth(),
    readAiraSwitches(prisma),
  ]);
  const mustSign = !(mayActUnsigned(token) && token.defaultActorUserId === userId);
  const secretReadable = isSecretReadable(token);
  const personRefusal = who.ok ? null : { status: who.status, code: who.code };
  const dead = tokenRefusal(token, now);
  const actor: ActorContext | null = who.ok ? { ...who.person, channel: null, groupFloor: false, viaAssertion: mustSign } : null;
  return {
    refusal: dead ? { status: dead.status, code: dead.code }
      : !airaOn ? { status: 503, code: 'agentic_disabled' }
        : mustSign && !secretReadable ? { status: 500, code: 'internal_error' }
          : personRefusal,
    token: { status: tokenStatus(token, now), expiresAt: token.expiresAt, daysLeft: token.expiresAt && daysBetween(businessToday(now), businessDayOf(token.expiresAt)) },
    serviceEnabled: airaOn,
    mustSign,
    secretReadable,
    person: { refusal: personRefusal, fullName: user?.fullName ?? null },
    level: actor && { own: actor.airaTier, token: actor.maxTier ?? null, effective: effectiveUserTier(actor.airaTier, false, actor.maxTier) },
    tools: actor && (await toolCounts(actor)),
    guardsReadable: guards.readable,
    linkBase: linkBase(),
    engine,
  };
}
