/** One pg connection for the upgrade scripts. They run on a v4.2.5 database, so none of them uses Prisma. */
import pg from 'pg';

/** Runs `fn` with a connected client and closes it; needs DATABASE_URL. */
export async function withClient(fn) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diatur.');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Runs `fn` in one transaction: commits its result, or rolls everything back. */
export async function inTransaction(client, fn, { readOnly = false } = {}) {
  await client.query(readOnly ? 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
  try {
    const result = await fn();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function tableExists(client, name) {
  const { rows } = await client.query('SELECT to_regclass($1) IS NOT NULL AS found', [name]);
  return rows[0].found;
}

/** Whether the migration finished on this database. */
export async function migrationApplied(client, name) {
  if (!(await tableExists(client, '_prisma_migrations'))) return false;
  const { rowCount } = await client.query(
    'SELECT 1 FROM _prisma_migrations WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL', [name],
  );
  return rowCount > 0;
}

/** Whether the migration started here, failed, and was not resolved yet: `migrate deploy` refuses to go on. */
export async function migrationFailed(client, name) {
  if (!(await tableExists(client, '_prisma_migrations'))) return false;
  const { rowCount } = await client.query(
    'SELECT 1 FROM _prisma_migrations WHERE migration_name = $1 AND finished_at IS NULL AND rolled_back_at IS NULL', [name],
  );
  return rowCount > 0;
}

/** Runs the script and turns an error into one line and exit code 1. */
export function runMain(main) {
  main().catch((error) => {
    console.error(`BERHENTI: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
