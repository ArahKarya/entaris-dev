import cron, { type ScheduledTask } from 'node-cron';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { runQuotationSweeper } from './quotationSweeper';
import { runDueRecurringTemplates } from '../services/recurringRunner';
import { runNotificationChecks } from '../services/notificationService';
import { runSettlementReminders } from '../services/paymentRequestNotify';
import { pollTelegramUpdates } from '../services/telegramService';
import { purgePendingClients } from '../mcp/oauth/clients';
import { purgeExpiredOauth } from '../mcp/oauth/grants';
import { expireWaitingRequests } from '../mcp/requestExpiry';
import { purgeExpiredNonces } from '../mcp/tokenService';
import { purgeArchivedChatSessions } from '../services/chat/retention';
import { runCrmMorningReminder } from '../services/crm/morningReminder';
import { purgeExpiredIdempotencyKeys } from '../middleware/idempotency';
import { runAiraDailySummary } from '../services/airaDailySummary';
import { runAiraMonitor } from '../services/airaMonitor';
import { purgeCallHistory } from '../mcp/callRetention';
import { purgeOldEvents } from '../services/aira/eventOutbox';
import { sendWaitingEvents } from '../services/aira/eventSender';
import { runRevenueAccrualJob } from '../services/revenueAccrualJob';
import { notifyPastYearsOpen } from '../services/pastYearNotice';

/**
 * Postgres advisory lock with a stable bigint key per job, so two instances never run
 * the same job. The pool does not pin connections, so the job runs inside $transaction()
 * with pg_try_advisory_xact_lock, which releases at COMMIT/ROLLBACK.
 */
async function withAdvisoryLock<T>(
  jobKey: bigint,
  job: () => Promise<T>,
): Promise<T | null> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe<Array<{ locked: boolean }>>(
      `SELECT pg_try_advisory_xact_lock(${jobKey.toString()}) AS locked`,
    );
    if (!rows[0]?.locked) {
      logger.debug({ jobKey: jobKey.toString() }, 'Job skipped (lock held by another instance)');
      return null;
    }
    return await job();
  }, { timeout: 5 * 60 * 1000 }); // 5 min — recurring runs can have many templates
}

/** Daily summary of what agents did, once for all instances (lock 008). A failure is made up for by the next one. */
export async function runAiraSummaryJob(now: Date = new Date()): Promise<number | null> {
  return withAdvisoryLock(BigInt('123456789008'), async () => {
    try {
      const sent = await runAiraDailySummary(now);
      if (sent > 0) logger.info({ sent }, 'AIRA daily summary sent');
      return sent;
    } catch (err) {
      logger.error({ err }, 'AIRA daily summary failed');
      return 0;
    }
  });
}

/**
 * Accrual of delivered goods without an Invoice, and the notice about a past year still open, once for all
 * instances (lock 012). Each accrual batch is a transaction of its own beside the one that holds the lock.
 */
export async function runAccrualJob(): Promise<void> {
  await withAdvisoryLock(BigInt('123456789012'), async () => {
    try {
      const result = await runRevenueAccrualJob(prisma);
      if (result.posted + result.refused > 0) logger.info(result, 'Delivery accrual run');
    } catch (err) {
      logger.error({ err }, 'Delivery accrual run failed');
    }
    await notifyPastYearsOpen(prisma).catch((err) => logger.error({ err }, 'Past fiscal year notice failed'));
  });
}

/** Notifications about the AIRA layer, once for all instances (lock 009). */
export async function runAiraMonitorJob(now: Date = new Date()): Promise<number | null> {
  return withAdvisoryLock(BigInt('123456789009'), async () => {
    try {
      const sent = await runAiraMonitor(now);
      if (sent > 0) logger.info({ sent }, 'AIRA monitor alerts sent');
      return sent;
    } catch (err) {
      logger.error({ err }, 'AIRA monitor failed');
      return 0;
    }
  });
}

let sendingEvents = false;

/**
 * Events for the AIRA engine. Without withAdvisoryLock, whose transaction would stay open while the
 * engine answers: every row is claimed on its own (eventSender.ts), so a second instance is no problem.
 */
async function runEventSender(): Promise<void> {
  if (sendingEvents) return;
  sendingEvents = true;
  try {
    const sent = await sendWaitingEvents();
    if (sent > 0) logger.info({ sent }, 'AIRA events sent');
  } catch (err) {
    logger.error({ err }, 'AIRA event sender failed');
  } finally {
    sendingEvents = false;
  }
}

const tasks: ScheduledTask[] = [];

/**
 * Purge tokenBlacklist rows whose JWT has already expired. The blacklist is
 * checked on every authenticated request — if it grows unbounded it slows
 * down findUnique.
 */
async function purgeExpiredTokens(): Promise<void> {
  try {
    const result = await prisma.tokenBlacklist.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
    if (result.count > 0) {
      logger.info({ deleted: result.count }, 'Purged expired blacklisted tokens');
    }
  } catch (err) {
    logger.error({ err }, 'Token blacklist purge failed');
  }
}

async function runRequestExpiry(): Promise<void> {
  try {
    const expired = await withAdvisoryLock(BigInt('123456789011'), () => expireWaitingRequests());
    if (expired) logger.info({ expired }, 'AIRA requests expired');
  } catch (err) {
    logger.error({ err }, 'AIRA request expiry failed');
  }
}

/**
 * Start every recurring job. Idempotent — safe to call multiple times in
 * tests, returns immediately if already started.
 */
let started = false;
export function startScheduler(): void {
  if (started) return;
  started = true;

  // Hourly: token blacklist cleanup. No advisory lock needed — DELETE is
  // already idempotent and cheap.
  tasks.push(
    cron.schedule('0 * * * *', () => {
      void purgeExpiredTokens();
      void purgeExpiredNonces().catch((err) => logger.error({ err }, 'MCP nonce purge failed'));
      void Promise.all([purgeExpiredOauth(), purgePendingClients()]).catch((err) => logger.error({ err }, 'OAuth purge failed'));
    }),
  );

  // Hourly: quotation lifecycle (auto-expire + notify-approaching).
  tasks.push(
    cron.schedule('15 * * * *', () => {
      void withAdvisoryLock(BigInt('123456789001'), () => runQuotationSweeper());
    }),
  );

  // Daily 02:00: execute due recurring transaction templates. Off-hours so it
  // doesn't contend with users. Idempotent via advisory lock (key 0x...02).
  tasks.push(
    cron.schedule('0 2 * * *', () => {
      void withAdvisoryLock(BigInt('123456789002'), async () => {
        try {
          const result = await runDueRecurringTemplates();
          if (result.executed > 0 || result.failed > 0) {
            logger.info(result, 'Recurring templates daily run');
          }
        } catch (err) {
          logger.error({ err }, 'Recurring templates daily run failed');
        }
      });
    }, { timezone: 'Asia/Jakarta' }),
  );

  // Daily 07:00 Asia/Jakarta: cek invoice jatuh tempo + stok rendah → notifikasi.
  // Dedup 24h di dalam runNotificationChecks bikin self-healing kalau terlewat.
  tasks.push(
    cron.schedule('0 7 * * *', () => {
      void withAdvisoryLock(BigInt('123456789003'), async () => {
        try {
          const { created } = await runNotificationChecks();
          if (created > 0) logger.info({ created }, 'Notification checks daily run');
          const reminders = await runSettlementReminders();
          if (reminders.created > 0) logger.info(reminders, 'Advance settlement reminders daily run');
        } catch (err) {
          logger.error({ err }, 'Notification checks daily run failed');
        }
      });
    }, { timezone: 'Asia/Jakarta' }),
  );

  // Tiap menit: poll getUpdates Telegram → tautkan /start <kode> ke user.
  // Ringan & langsung skip kalau Telegram nonaktif/no token.
  tasks.push(
    cron.schedule('* * * * *', () => {
      void withAdvisoryLock(BigInt('123456789004'), () => pollTelegramUpdates());
    }),
  );

  // Daily 03:30 Asia/Jakarta: retensi chat (hanya bila AIRA_CHAT_RETENTION_DAYS diisi; hanya sesi ARSIP).
  tasks.push(
    cron.schedule('30 3 * * *', () => {
      void withAdvisoryLock(BigInt('123456789005'), async () => {
        try {
          const result = await purgeArchivedChatSessions();
          if (result.deleted > 0) logger.info(result, 'Chat retention daily run');
        } catch (err) {
          logger.error({ err }, 'Chat retention daily run failed');
        }
      });
    }, { timezone: 'Asia/Jakarta' }),
  );

  // Every 5 minutes: CRM morning reminder. Time and weekdays come from CrmSetting; the job
  // sends at most once per business day (claimed in the DB), so this is a cheap no-op otherwise.
  tasks.push(
    cron.schedule('*/5 * * * *', () => {
      void withAdvisoryLock(BigInt('123456789006'), async () => {
        try {
          const sent = await runCrmMorningReminder();
          if (sent > 0) logger.info({ sent }, 'CRM morning reminder sent');
        } catch (err) {
          logger.error({ err }, 'CRM morning reminder run failed');
        }
      });
    }),
  );

  // Daily 03:45 Asia/Jakarta: Idempotency-Key claims are kept 7 days (E7-R3, owner decision #29).
  tasks.push(
    cron.schedule('45 3 * * *', () => {
      void withAdvisoryLock(BigInt('123456789007'), async () => {
        try {
          const deleted = await purgeExpiredIdempotencyKeys();
          if (deleted > 0) logger.info({ deleted }, 'Purged expired idempotency keys');
        } catch (err) {
          logger.error({ err }, 'Idempotency key purge failed');
        }
      });
    }, { timezone: 'Asia/Jakarta' }),
  );

  // Daily 17:00:30 Asia/Jakarta: the half minute lets calls that ended by 17:00 reach the call history.
  tasks.push(
    cron.schedule('30 0 17 * * *', () => { void runAiraSummaryJob(); }, { timezone: 'Asia/Jakarta' }),
  );

  // Every 10 minutes: tell the super-admins when agents cannot work, lose their token soon, or post far more than usual.
  tasks.push(
    cron.schedule('*/10 * * * *', () => { void runAiraMonitorJob(); }),
  );

  // Every minute: events for the AIRA engine; nothing is read or sent while they are not set up.
  tasks.push(
    cron.schedule('* * * * *', () => { void runEventSender(); }),
  );

  // Daily 03:50 Asia/Jakarta: retention of the AIRA call history (plan step 13 #11) and of the events.
  tasks.push(
    cron.schedule('50 3 * * *', () => {
      void withAdvisoryLock(BigInt('123456789010'), async () => {
        try {
          const purged = await purgeCallHistory();
          if (purged.emptied + purged.deleted > 0) logger.info(purged, 'AIRA call history retention run');
        } catch (err) {
          logger.error({ err }, 'AIRA call history retention failed');
        }
        await purgeOldEvents(prisma).catch((err) => logger.error({ err }, 'AIRA event retention failed'));
      });
    }, { timezone: 'Asia/Jakarta' }),
  );

  // Hourly: AIRA requests nobody decided within 7 days are closed and their requesters told.
  tasks.push(
    cron.schedule('25 * * * *', () => {
      void runRequestExpiry();
    }),
  );

  // Daily 01:20 Asia/Jakarta, after midnight so a month that ended is accrued the next day.
  tasks.push(
    cron.schedule('20 1 * * *', () => { void runAccrualJob(); }, { timezone: 'Asia/Jakarta' }),
  );

  // Once at startup to catch anything missed during downtime.
  void runQuotationSweeper();
  void runRequestExpiry();
  void purgeExpiredTokens();

  logger.info(`Scheduler started: ${tasks.length} cron tasks registered`);
}

export function stopScheduler(): void {
  for (const t of tasks) {
    try { t.stop(); } catch { /* ignore */ }
  }
  tasks.length = 0;
  started = false;
}
