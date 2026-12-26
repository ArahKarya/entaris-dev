// Schema guards for /api/health-check: database objects the app relies on for integrity but that
// Prisma does not model (triggers, CHECK constraints). Detection only, never fixable from the UI;
// the message names the remedy for each problem. Later guards add entries here.
import { prisma } from '../../lib/prisma';
import type { CheckResult } from './checks';
import { findCheckConstraints } from '../../services/checkConstraints';
import { SALES_DOC_TOTAL_CONSTRAINTS } from '../../services/salesDocTotals';

export interface RequiredTrigger {
  table: string;
  name: string;
  /** What breaks without the trigger, as an Indonesian clause for the health message ("jejak audit bisa diubah"). */
  purpose: string;
}

/**
 * audit_trail append-only (E7-R11, migration 20261106000000_audit_trail_append_only);
 * payment_allocations append-only (E7-R14, migration 20261201100000_payment_allocation_soft_cancel);
 * document_revisions append-only (E7-R14, migration 20261201900000_document_revisions).
 */
export const REQUIRED_TRIGGERS: readonly RequiredTrigger[] = [
  { table: 'audit_trail', name: 'audit_trail_append_only_row', purpose: 'jejak audit bisa diubah' },
  { table: 'audit_trail', name: 'audit_trail_append_only_truncate', purpose: 'jejak audit bisa diubah' },
  { table: 'payment_allocations', name: 'payment_allocations_append_only_update', purpose: 'riwayat alokasi pembayaran bisa diubah' },
  { table: 'payment_allocations', name: 'payment_allocations_append_only_delete', purpose: 'riwayat alokasi pembayaran bisa diubah' },
  { table: 'document_revisions', name: 'document_revisions_append_only_row', purpose: 'arsip revisi dokumen bisa diubah' },
];

interface TriggerRow {
  table: string;
  name: string;
  /** pg_trigger.tgenabled: 'D' = disabled; 'O', 'R', 'A' fire. */
  enabled: string;
}

/** Error when a required trigger is missing or disabled. */
export async function checkRequiredTriggers(): Promise<CheckResult> {
  const tables = [...new Set(REQUIRED_TRIGGERS.map((t) => t.table))];
  const rows = await prisma.$queryRaw<TriggerRow[]>`
    SELECT c.relname AS "table", t.tgname AS "name", t.tgenabled::text AS "enabled"
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname = ANY(${tables}::text[])
       AND NOT t.tgisinternal
  `;
  const found = new Map(rows.map((r) => [`${r.table}.${r.name}`, r.enabled]));
  const problems = REQUIRED_TRIGGERS.flatMap((t): Array<RequiredTrigger & { problem: 'missing' | 'disabled' }> => {
    const enabled = found.get(`${t.table}.${t.name}`);
    if (enabled === undefined) return [{ ...t, problem: 'missing' }];
    if (enabled === 'D') return [{ ...t, problem: 'disabled' }];
    return [];
  });

  // The remedy depends on the problem: a restart re-applies the migration only when
  // _prisma_migrations no longer lists it (restore of an older dump); a trigger disabled or dropped
  // by hand stays broken after a restart (MIGRATION.md, "Migrasi trigger ...").
  const missingRows = problems.filter((p) => p.problem === 'missing');
  const missing = missingRows.length;
  const disabledRows = problems.filter((p) => p.problem === 'disabled');
  const disabled = disabledRows.map((p) => `${p.table}.${p.name}`).join(', ');
  const purposes = [...new Set(problems.map((p) => p.purpose))].join(', ');
  return {
    name: 'Required Database Triggers',
    status: problems.length > 0 ? 'error' : 'ok',
    message: problems.length === 0
      ? 'Semua trigger database aktif'
      : missing > 0 && disabled
        ? `${missing} trigger database hilang dan ${problems.length - missing} nonaktif; ${purposes}. Jalankan ulang SQL migrasi trigger sesuai MIGRATION.md (bagian Migrasi trigger).`
        : missing > 0
          ? `${missing} trigger database hilang; ${purposes}. Setelah restore cadangan lama, mulai ulang aplikasi; bila tetap merah, jalankan ulang SQL migrasi trigger sesuai MIGRATION.md (bagian Migrasi trigger).`
          : `${problems.length} trigger database nonaktif; ${purposes}. Aktifkan lagi dengan ALTER TABLE <tabel> ENABLE TRIGGER <nama> untuk: ${disabled}.`,
    count: problems.length,
    details: problems.map(({ table, name, problem }) => ({ table, name, problem })),
    fixable: false,
  };
}

export interface RequiredConstraint {
  table: string;
  name: string;
  /** What breaks without the constraint, as an Indonesian clause for the health message. */
  purpose: string;
}

/**
 * CHECK constraints the app relies on: the sales document totals (E4-R12, migration
 * 20261202000000_sales_doc_total_check). They are added NOT VALID: new and changed documents are
 * checked, older ones only once scripts/repair/e11-sales-total-validate.ts has validated the table.
 */
export const REQUIRED_CONSTRAINTS: readonly RequiredConstraint[] = SALES_DOC_TOTAL_CONSTRAINTS.map((c) => ({
  table: c.table, name: c.name, purpose: 'total dokumen penjualan bisa negatif',
}));

function constraintMessage(missing: readonly RequiredConstraint[], notValidated: number): string {
  if (missing.length === 0) {
    return notValidated === 0
      ? 'Semua aturan wajib database aktif'
      : `${notValidated} aturan wajib database belum diperiksa untuk dokumen lama: dokumen baru sudah dicek, dokumen lama bertotal negatif mungkin masih ada. Setelah akuntan menyetujui, minta operator sistem memeriksanya (MIGRATION.md, bagian Constraint total dokumen penjualan).`;
  }
  const purposes = [...new Set(missing.map((c) => c.purpose))].join(', ');
  return notValidated === 0
    ? `${missing.length} constraint database hilang; ${purposes}. Setelah restore cadangan lama, mulai ulang aplikasi; bila tetap merah, jalankan ulang SQL migrasi constraint sesuai MIGRATION.md (bagian Constraint total dokumen penjualan).`
    : `${missing.length} constraint database hilang dan ${notValidated} belum divalidasi; ${purposes}. Setelah restore cadangan lama, mulai ulang aplikasi; bila tetap merah, jalankan ulang SQL migrasi constraint sesuai MIGRATION.md (bagian Constraint total dokumen penjualan).`;
}

/** Error when a required CHECK constraint is missing, warning while one is not validated. */
export async function checkRequiredConstraints(): Promise<CheckResult> {
  const rows = await findCheckConstraints(prisma, [...new Set(REQUIRED_CONSTRAINTS.map((c) => c.table))]);
  const found = new Map(rows.map((r) => [`${r.table}.${r.name}`, r.validated]));
  const problems = REQUIRED_CONSTRAINTS.flatMap((c): Array<RequiredConstraint & { problem: 'missing' | 'not-validated' }> => {
    const validated = found.get(`${c.table}.${c.name}`);
    return validated ? [] : [{ ...c, problem: validated === undefined ? 'missing' : 'not-validated' }];
  });
  const missing = problems.filter((p) => p.problem === 'missing');
  return {
    name: 'Required Database Constraints',
    status: missing.length > 0 ? 'error' : problems.length > 0 ? 'warning' : 'ok',
    message: constraintMessage(missing, problems.length - missing.length),
    count: problems.length,
    details: problems.map(({ table, name, problem }) => ({ table, name, problem })),
    fixable: false,
  };
}
