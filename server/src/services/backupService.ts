// Database backup and restore (E7-R12), shared by routes/backup.ts and the data reset in
// routes/settings/dummyData.ts.
//
// - Every dump is `pg_dump --clean --if-exists | gzip` into BACKUP_DIR (default <cwd>/backups, the
//   /app/server/backups volume in Docker). A dump only counts as done when pg_dump and gzip both
//   exit 0 and the file is flushed; otherwise the partial file is deleted.
// - Files are named by kind (`backup-`, `pre-reset-`, `pre-restore-`, `upload-`) and each kind is
//   rotated on its own (BACKUP_RETENTION), so safety backups and uploads never push out routine
//   backups. Files with any other name (e.g. scripts/backup.sh output) are never rotated.
// - A restore first checks the whole archive (`gunzip -t`), then takes a `pre-restore` safety backup
//   of the target database (its rotation never deletes the file being restored), then replays the
//   dump with `psql -v ON_ERROR_STOP=1 --single-transaction`: one error rolls everything back.
//   psql commits when its input ends, so a stream cut short after the check, or a timeout, may
//   leave the restore applied; that is reported as RESTORE_UNCERTAIN, never as "unchanged".

import { spawn, execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../lib/logger';
import { holdAiraSafeguards, type Finished } from './airaRestore';
import { DISCARD_WAITING_EVENTS_SQL } from './aira/eventOutbox';
import { systemAccounts } from './systemAccounts';
import { invalidatePermissionCache } from './permissionService';
import { invalidateTelegramConfigCache } from './telegramService';

export type BackupKind = 'backup' | 'pre-reset' | 'pre-restore' | 'upload';
/** Kinds made by a dump; `upload` files come from POST /api/backup/upload. */
export type DumpKind = Exclude<BackupKind, 'upload'>;

/** Files kept per kind (owner decision 2: 5 routine, 3 pre-reset, 3 pre-restore, 5 uploaded). */
export const BACKUP_RETENTION: Readonly<Record<BackupKind, number>> = {
  backup: 5,
  'pre-reset': 3,
  'pre-restore': 3,
  upload: 5,
};

const DEFAULT_DUMP_TIMEOUT_MS = 120_000;
const DEFAULT_RESTORE_TIMEOUT_MS = 300_000;

export interface BackupFile {
  filename: string;
  size: number;
  date: string;
  kind: BackupKind | null;
}

export interface DbConn { host: string; port: string; user: string; password: string; db: string }

export interface DbTarget {
  /** Postgres URL to dump or restore instead of DATABASE_URL (tests point it at a scratch database). */
  databaseUrl?: string;
}

/** Backup folder, read on every call so BACKUP_DIR set after import still applies. */
export function backupDir(): string {
  return process.env.BACKUP_DIR || path.resolve(process.cwd(), 'backups');
}

function envMs(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const dumpTimeoutMs = () => envMs('BACKUP_DUMP_TIMEOUT_MS', DEFAULT_DUMP_TIMEOUT_MS);
export const restoreTimeoutMs = () => envMs('BACKUP_RESTORE_TIMEOUT_MS', DEFAULT_RESTORE_TIMEOUT_MS);

/** The kind a file name belongs to, or null for files this app did not name (never rotated). */
export function backupKindOf(filename: string): BackupKind | null {
  if (!filename.endsWith('.sql.gz')) return null;
  // pre-restore/pre-reset before backup: none is a prefix of another, but keep the longest first.
  for (const kind of ['pre-restore', 'pre-reset', 'backup', 'upload'] as const) {
    if (filename.startsWith(`${kind}-`)) return kind;
  }
  return null;
}

/** YYYYMMDDHHMMSS (UTC), the timestamp used in backup file names since the first release. */
function stamp(now: Date): string {
  return now.toISOString().replace(/[:\-T]/g, '').replace(/\..+$/, '').slice(0, 15);
}

/**
 * Name for an uploaded file: never the client's name, so an upload cannot overwrite another upload
 * or an official backup with the same name.
 */
export function uploadFileName(now: Date = new Date(), rand: string = randomBytes(4).toString('hex')): string {
  return `upload-${stamp(now)}-${rand}.sql.gz`;
}

/** `<kind>-<timestamp>.sql.gz`, with `-2`, `-3`, ... when a file of that second already exists. */
function dumpFileName(kind: DumpKind, now: Date, dir: string): string {
  const base = `${kind}-${stamp(now)}`;
  let name = `${base}.sql.gz`;
  for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `${base}-${n}.sql.gz`;
  return name;
}

/**
 * Absolute path of a backup file from a client-supplied name, or null when the name is not a
 * plain `.sql.gz` file name (no directories, no traversal).
 */
export function resolveBackupPath(filename: unknown): string | null {
  if (typeof filename !== 'string' || !filename) return null;
  const sanitized = path.basename(filename);
  if (!sanitized.endsWith('.sql.gz')) return null;
  return path.join(backupDir(), sanitized);
}

export async function ensureBackupDir(): Promise<string> {
  const dir = backupDir();
  await fs.promises.mkdir(dir, { recursive: true });
  return dir;
}

export function parseDatabaseUrl(url: string = process.env.DATABASE_URL || ''): DbConn {
  try {
    const u = new URL(url);
    return {
      host: u.hostname || 'localhost',
      port: u.port || '5432',
      user: decodeURIComponent(u.username) || 'postgres',
      password: decodeURIComponent(u.password),
      db: u.pathname.replace(/^\//, '') || 'finance',
    };
  } catch {
    return { host: 'localhost', port: '5432', user: 'postgres', password: '', db: 'finance' };
  }
}

/** Check if we're running inside Docker */
function isInsideDocker(): boolean {
  return fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
}

/** Check if pg_dump is available locally */
function hasPgDumpLocally(): boolean {
  try {
    execFileSync('pg_dump', ['--version'], { stdio: 'pipe', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Without local client tools (dev machine), run them inside the Compose DB service. */
const useLocalTools = () => isInsideDocker() || hasPgDumpLocally();
const dbContainerService = () => process.env.DB_DOCKER_SERVICE || 'db';

export function buildDumpCommand(c: DbConn, local = useLocalTools()): { cmd: string; args: string[] } {
  const pgFlags = ['--no-owner', '--no-privileges', '--clean', '--if-exists'];
  if (local) return { cmd: 'pg_dump', args: ['-h', c.host, '-p', c.port, '-U', c.user, '-d', c.db, ...pgFlags] };
  return { cmd: 'docker', args: ['compose', 'exec', '-T', dbContainerService(), 'pg_dump', '-U', c.user, '-d', c.db, ...pgFlags] };
}

/** psql that stops at the first error and runs the whole dump as one transaction. */
export function buildRestoreCommand(c: DbConn, local = useLocalTools()): { cmd: string; args: string[] } {
  const psqlFlags = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction'];
  if (local) return { cmd: 'psql', args: ['-h', c.host, '-p', c.port, '-U', c.user, '-d', c.db, ...psqlFlags] };
  return { cmd: 'docker', args: ['compose', 'exec', '-T', dbContainerService(), 'psql', '-U', c.user, '-d', c.db, ...psqlFlags] };
}

/**
 * `dumpCmd | compressCmd > outputPath`. Resolves only when both processes exited 0 and the file is
 * flushed; on any failure both processes are stopped and the partial file is deleted.
 */
export function spawnPipeline(
  dumpCmd: string,
  dumpArgs: readonly string[],
  compressCmd: string,
  compressArgs: readonly string[],
  outputPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const dumper = spawn(dumpCmd, dumpArgs as string[], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const compressor = spawn(compressCmd, compressArgs as string[], { stdio: ['pipe', 'pipe', 'pipe'] });
    const outStream = fs.createWriteStream(outputPath);

    let dumpStderr = '';
    let compressStderr = '';
    dumper.stderr.on('data', (chunk: Buffer) => { dumpStderr += chunk.toString(); });
    compressor.stderr.on('data', (chunk: Buffer) => { compressStderr += chunk.toString(); });

    dumper.stdout.pipe(compressor.stdin);
    compressor.stdout.pipe(outStream);
    // gzip exiting early closes its stdin; the EPIPE is reported through its exit code instead.
    compressor.stdin.on('error', () => { /* handled by the compressor close event */ });

    let settled = false;
    let dumpDone = false;
    let compressDone = false;
    let written = false;

    const finish = (err?: Error) => {
      if (settled) return;
      if (!err && !(dumpDone && compressDone && written)) return;
      settled = true;
      clearTimeout(timer);
      if (!err) return resolve();
      dumper.kill('SIGTERM');
      compressor.kill('SIGTERM');
      outStream.destroy();
      fs.promises.unlink(outputPath).catch(() => { /* never created, or already gone */ }).finally(() => reject(err));
    };

    const timer = setTimeout(() => finish(new Error(`${dumpCmd} timed out`)), timeoutMs);

    dumper.on('error', (err) => finish(new Error(`${dumpCmd} spawn error: ${err.message}`)));
    compressor.on('error', (err) => finish(new Error(`${compressCmd} spawn error: ${err.message}`)));
    outStream.on('error', (err) => finish(new Error(`File write error: ${err.message}`)));
    dumper.on('close', (code) => {
      if (code !== 0) return finish(new Error(`${dumpCmd} exited ${code}: ${dumpStderr}`));
      dumpDone = true;
      finish();
    });
    compressor.on('close', (code) => {
      if (code !== 0) return finish(new Error(`${compressCmd} exited ${code}: ${compressStderr}`));
      compressDone = true;
      finish();
    });
    outStream.on('finish', () => { written = true; finish(); });
  });
}

/**
 * The restore may have been committed although the pipeline failed: psql exited 0 after reading a
 * stream gunzip reported as broken, or the timeout fired while psql could already be committing.
 */
export class RestoreMayHaveAppliedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreMayHaveAppliedError';
  }
}

/**
 * `decompressCmd | restoreCmd`; resolves when both exited 0. A psql failure means its transaction
 * rolled back; psql exiting 0 while gunzip failed, or a timeout, rejects with RestoreMayHaveAppliedError.
 * `lastSql` follows the dump in the same transaction, so nobody ever reads the restored rows without it.
 */
export function spawnRestorePipeline(
  decompressCmd: string,
  decompressArgs: readonly string[],
  restoreCmd: string,
  restoreArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  lastSql = '',
): Promise<void> {
  return new Promise((resolve, reject) => {
    const decompressor = spawn(decompressCmd, decompressArgs as string[], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const restorer = spawn(restoreCmd, restoreArgs as string[], { env, stdio: ['pipe', 'pipe', 'pipe'] });

    let decompStderr = '';
    let restoreStderr = '';
    decompressor.stderr.on('data', (chunk: Buffer) => { decompStderr += chunk.toString(); });
    restorer.stderr.on('data', (chunk: Buffer) => { restoreStderr += chunk.toString(); });
    restorer.stdout.on('data', () => { /* drain stdout so psql never blocks on a full pipe */ });

    decompressor.stdout.pipe(restorer.stdin, { end: false });
    decompressor.stdout.on('end', () => { restorer.stdin.end(`\n${lastSql}\n`); });
    // psql stopping at the first error closes its stdin; its exit code reports the failure.
    restorer.stdin.on('error', () => { /* handled by the restorer close event */ });

    let settled = false;
    let decompDone = false;
    let restoreDone = false;
    let decompError: string | null = null;

    const finish = (err?: Error) => {
      if (settled) return;
      if (!err && !(decompDone && restoreDone)) return;
      settled = true;
      clearTimeout(timer);
      if (!err) return resolve();
      decompressor.kill('SIGTERM');
      restorer.kill('SIGTERM');
      reject(err);
    };

    const timer = setTimeout(() => finish(new RestoreMayHaveAppliedError('restore timed out')), timeoutMs);

    decompressor.on('error', (err) => finish(new Error(`${decompressCmd} error: ${err.message}`)));
    restorer.on('error', (err) => finish(new Error(`${restoreCmd} error: ${err.message}`)));
    // psql's own error wins over gunzip's broken pipe when psql stops first.
    restorer.on('close', (code) => {
      if (code !== 0) return finish(new Error(`${restoreCmd} exited ${code}: ${restoreStderr}`));
      if (decompError) return finish(new RestoreMayHaveAppliedError(decompError));
      restoreDone = true;
      finish();
    });
    // A gunzip failure does not stop psql, which commits whatever it read at EOF: wait for psql's
    // exit code to know whether the transaction rolled back.
    decompressor.on('close', (code) => {
      if (code !== 0) {
        decompError = `${decompressCmd} exited ${code}: ${decompStderr}`;
        if (restoreDone) finish(new RestoreMayHaveAppliedError(decompError));
        return;
      }
      decompDone = true;
      finish();
    });
  });
}

async function readBackupFiles(dir: string): Promise<BackupFile[]> {
  const entries = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.sql.gz'));
  const files: BackupFile[] = [];
  for (const f of entries) {
    const stat = await fs.promises.stat(path.join(dir, f));
    files.push({ filename: f, size: stat.size, date: stat.mtime.toISOString(), kind: backupKindOf(f) });
  }
  return files.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
}

/** Backup files, newest first. */
export async function listBackups(): Promise<BackupFile[]> {
  return readBackupFiles(await ensureBackupDir());
}

export interface RotateOptions {
  /** File names never deleted by this rotation (the file about to be restored). */
  keep?: readonly string[];
}

/**
 * Keeps the newest BACKUP_RETENTION[kind] files of each kind; files of no kind are left alone.
 * A `keep` file is spared even when it is past the limit; the next rotation removes it.
 */
export async function rotateBackups(options: RotateOptions = {}): Promise<string[]> {
  const dir = await ensureBackupDir();
  const files = await readBackupFiles(dir);
  const keep = new Set(options.keep ?? []);
  const removed: string[] = [];
  for (const kind of Object.keys(BACKUP_RETENTION) as BackupKind[]) {
    const excess = files.filter((x) => x.kind === kind).slice(BACKUP_RETENTION[kind]);
    for (const f of excess.filter((x) => !keep.has(x.filename))) {
      try {
        await fs.promises.unlink(path.join(dir, f.filename));
        removed.push(f.filename);
        logger.info(`Backup rotated: deleted ${f.filename}`);
      } catch (err) {
        logger.error({ err }, `Failed to delete backup ${f.filename}`);
      }
    }
  }
  return removed;
}

/** Dumps the database into a new `<kind>-<timestamp>.sql.gz`, then rotates (sparing `rotate.keep`). */
export async function createBackup(kind: DumpKind, target: DbTarget = {}, rotate: RotateOptions = {}): Promise<BackupFile> {
  const dir = await ensureBackupDir();
  const conn = parseDatabaseUrl(target.databaseUrl);
  const filename = dumpFileName(kind, new Date(), dir);
  const filepath = path.join(dir, filename);
  const { cmd, args } = buildDumpCommand(conn);

  await spawnPipeline(cmd, args, 'gzip', [], filepath, { ...process.env, PGPASSWORD: conn.password }, dumpTimeoutMs());

  const stat = await fs.promises.stat(filepath);
  await rotateBackups(rotate);
  return { filename, size: stat.size, date: stat.mtime.toISOString(), kind };
}

/** Error code: the safety backup before a restore or reset failed, so nothing was changed. */
export const SAFETY_BACKUP_FAILED = 'SAFETY_BACKUP_FAILED';
/** Error code: psql rejected the dump; the single transaction rolled back, so nothing was changed. */
export const RESTORE_FAILED = 'RESTORE_FAILED';
/** Error code: `gunzip -t` rejected the file (truncated or damaged); nothing was run or changed. */
export const BACKUP_FILE_INVALID = 'BACKUP_FILE_INVALID';
/** Error code: the restore failed after psql may have committed; the safety backup undoes it. */
export const RESTORE_UNCERTAIN = 'RESTORE_UNCERTAIN';

/** Error code: the backup is in, but what it must not undo for AIRA is not written yet (services/airaRestore.ts). */
export const RESTORE_CLEANUP_FAILED = 'RESTORE_CLEANUP_FAILED';

type BackupErrorCode = typeof RESTORE_CLEANUP_FAILED | typeof SAFETY_BACKUP_FAILED | typeof RESTORE_FAILED | typeof BACKUP_FILE_INVALID | typeof RESTORE_UNCERTAIN;

/** A restore or safety-backup failure, with the safety backup name when one was made. */
export class BackupOperationError extends Error {
  constructor(
    readonly code: BackupErrorCode,
    readonly reason: unknown,
    readonly safetyBackup: string | null = null,
    /** With RESTORE_UNCERTAIN: the AIRA clean-up failed as well, so it waits for the next start. */
    readonly cleanupFailed = false,
  ) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = 'BackupOperationError';
  }
}

/**
 * Drops in-memory copies of database rows that a restore or reset replaces: system account
 * mappings, roles and rights, and the Telegram configuration. The next read loads them again.
 */
export function invalidateRuntimeCaches(): void {
  systemAccounts.invalidateCache();
  invalidatePermissionCache();
  invalidateTelegramConfigCache();
}

/** Resolves when `gunzip -t` reads the whole archive without error (complete gzip stream, CRC ok). */
export function verifyArchive(filepath: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cmd = 'gunzip -t';
    const proc = spawn('gunzip', ['-t', filepath], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => { proc.kill('SIGTERM'); reject(new Error(`${cmd} timed out`)); }, timeoutMs);
    proc.on('error', (err) => { clearTimeout(timer); reject(new Error(`${cmd} error: ${err.message}`)); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}: ${stderr}`));
    });
  });
}

export type Restored = Finished & { safetyBackup: string };

let lastRestore: Promise<unknown> = Promise.resolve();

/** One restore at a time: the next one waits, because they share the database and what is held for AIRA. */
export function restoreBackup(filepath: string, target: DbTarget = {}): Promise<Restored> {
  const restore = lastRestore.then(() => runRestore(filepath, target));
  lastRestore = restore.catch(() => undefined);
  return restore;
}

/**
 * Restores `filepath` (an existing file in BACKUP_DIR) into the database: the archive is checked
 * whole first, then a `pre-restore` safety backup (no restore when either fails; its rotation
 * spares `filepath`), then one all-or-nothing psql transaction. Runtime caches are dropped
 * afterwards either way. A restore that was, or may have been, applied leaves every AIRA feature off, and
 * the guards, the tokens and a stopped AIRA from before it in force (services/airaRestore.ts); `airaOff`
 * says that AIRA was stopped before the restore and still is, `heldTokens` how many tokens wait for a super-admin.
 */
async function runRestore(filepath: string, target: DbTarget): Promise<Restored> {
  try {
    await verifyArchive(filepath, restoreTimeoutMs());
  } catch (err) {
    throw new BackupOperationError(BACKUP_FILE_INVALID, err);
  }

  let safety: BackupFile;
  try {
    safety = await createBackup('pre-restore', target, { keep: [path.basename(filepath)] });
  } catch (err) {
    throw new BackupOperationError(SAFETY_BACKUP_FAILED, err);
  }

  const conn = parseDatabaseUrl(target.databaseUrl);
  const { cmd, args } = buildRestoreCommand(conn);
  const safeguards = await holdAiraSafeguards(backupDir(), target.databaseUrl).catch((err: unknown) => {
    throw new BackupOperationError(RESTORE_FAILED, err, safety.filename);
  });
  let failure: BackupOperationError | null = null;
  try {
    await spawnRestorePipeline('gunzip', ['-c', filepath], cmd, args, { ...process.env, PGPASSWORD: conn.password }, restoreTimeoutMs(), DISCARD_WAITING_EVENTS_SQL);
  } catch (err) {
    failure = new BackupOperationError(err instanceof RestoreMayHaveAppliedError ? RESTORE_UNCERTAIN : RESTORE_FAILED, err, safety.filename);
  } finally {
    invalidateRuntimeCaches();
  }
  if (failure?.code === RESTORE_FAILED) {
    safeguards.release();
    throw failure;
  }
  let finished: Finished;
  try {
    finished = await safeguards.apply();
  } catch (err) {
    logger.error({ err }, 'Restore: what the restore must not undo for AIRA is not written yet, the next start tries again');
    throw new BackupOperationError(failure?.code ?? RESTORE_CLEANUP_FAILED, failure?.reason ?? err, safety.filename, true);
  }
  if (failure) throw failure;
  return { safetyBackup: safety.filename, ...finished };
}
