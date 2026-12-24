// Whether agents can work: the database answers and the tool registry holds tools. Skipped tools leave
// the rest working, so they are reported (services/airaMonitor.ts) without making the service unhealthy.

import { listTools, loadRegistry } from '../ai/registry';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';

const DB_TIMEOUT_MS = 3_000;
/** /mcp/health is open to anyone: many requests cost one query per this time. */
const REUSE_MS = 5_000;

export interface RegistryState { loaded: number; skipped: string[] }

export const registryState = (): RegistryState => ({ loaded: listTools().length, skipped: loadRegistry().result.skipped });

async function databaseAnswers(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), DB_TIMEOUT_MS); });
    const ok = await Promise.race([prisma.$queryRaw`SELECT 1`.then(() => true), late]);
    if (!ok) logger.error({ timeoutMs: DB_TIMEOUT_MS }, 'MCP: database tidak menjawab cek kesiapan tepat waktu');
    return ok;
  } catch (err) {
    logger.error({ err }, 'MCP: database tidak menjawab cek kesiapan');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let last: { at: number; ok: Promise<boolean> } | null = null;

export async function isServiceable(nowMs: number = Date.now()): Promise<boolean> {
  if (registryState().loaded === 0) return false;
  if (!last || nowMs - last.at >= REUSE_MS || nowMs < last.at) last = { at: nowMs, ok: databaseAnswers() };
  return last.ok;
}

/** For tests. */
export const forgetReadiness = (): void => { last = null; };
