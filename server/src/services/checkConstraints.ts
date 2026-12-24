import type { Prisma } from '@prisma/client';

/** A CHECK constraint as the database has it. */
export interface CheckConstraint {
  table: string;
  name: string;
  /** False while it is NOT VALID: new and changed rows are checked, the rows stored before it are not. */
  validated: boolean;
  definition: string;
}

/** The CHECK constraints of the given tables, read from the catalog of the current schema. */
export function findCheckConstraints(db: Pick<Prisma.TransactionClient, '$queryRaw'>, tables: readonly string[]): Promise<CheckConstraint[]> {
  return db.$queryRaw<CheckConstraint[]>`
    SELECT c.relname AS "table", k.conname AS "name", k.convalidated AS "validated", pg_get_constraintdef(k.oid) AS "definition"
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname = ANY(${[...tables]}::text[])
       AND k.contype = 'c'
  `;
}
