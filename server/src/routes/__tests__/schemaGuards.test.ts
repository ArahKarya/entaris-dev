import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock('../../lib/prisma', () => ({ prisma: { $queryRaw: db.queryRaw } }));

import {
  REQUIRED_CONSTRAINTS, REQUIRED_TRIGGERS as GUARDS, checkRequiredConstraints, checkRequiredTriggers, type RequiredTrigger,
} from '../health/schemaGuards';
import { translateMessage } from '../../i18n/translateMessage';

const REQUIRED_TRIGGERS = GUARDS as RequiredTrigger[];
/** The payment_allocations triggers fire unless a case names them (E7-R14). */
const PAYMENT_ALLOCATION_TRIGGERS: Record<string, string> = {
  payment_allocations_append_only_update: 'O',
  payment_allocations_append_only_delete: 'O',
};
/** The document_revisions trigger fires unless a case names it (E7-R14, PR-8.P10). */
const DOCUMENT_REVISION_TRIGGERS: Record<string, string> = { document_revisions_append_only_row: 'O' };
const rows = (enabled: Record<string, string>) => {
  const state: Record<string, string> = { ...PAYMENT_ALLOCATION_TRIGGERS, ...DOCUMENT_REVISION_TRIGGERS, ...enabled };
  return REQUIRED_TRIGGERS.filter((t) => state[t.name] !== undefined).map((t) => ({ table: t.table, name: t.name, enabled: state[t.name] }));
};

beforeEach(() => db.queryRaw.mockReset());

describe('checkRequiredTriggers', () => {
  it('is ok when both audit triggers exist and fire', async () => {
    db.queryRaw.mockResolvedValue(rows({ audit_trail_append_only_row: 'O', audit_trail_append_only_truncate: 'O' }));
    const r = await checkRequiredTriggers();
    expect(r).toMatchObject({ status: 'ok', count: 0, fixable: false });
  });

  it('is an error when a trigger is missing', async () => {
    db.queryRaw.mockResolvedValue(rows({ audit_trail_append_only_row: 'O' }));
    const r = await checkRequiredTriggers();
    expect(r.status).toBe('error');
    expect(r.count).toBe(1);
    expect(r.details).toEqual([{ table: 'audit_trail', name: 'audit_trail_append_only_truncate', problem: 'missing' }]);
    // A restart helps only after restoring an older dump; otherwise the migration SQL is re-run.
    expect(r.message).toMatch(/^1 trigger database hilang; jejak audit bisa diubah\..*mulai ulang aplikasi.*MIGRATION\.md/);
    expect(r.message).not.toContain('ENABLE TRIGGER');
  });

  it('is an error when a trigger is disabled', async () => {
    db.queryRaw.mockResolvedValue(rows({ audit_trail_append_only_row: 'D', audit_trail_append_only_truncate: 'O' }));
    const r = await checkRequiredTriggers();
    expect(r.status).toBe('error');
    expect(r.details).toEqual([{ table: 'audit_trail', name: 'audit_trail_append_only_row', problem: 'disabled' }]);
    // migrate deploy skips an applied migration, so a restart would not re-enable it.
    expect(r.message).toContain('ENABLE TRIGGER <nama> untuk: audit_trail.audit_trail_append_only_row.');
    expect(r.message).not.toContain('mulai ulang');
    expect(r.message).toContain('ALTER TABLE <tabel> ENABLE TRIGGER');
  });

  it('builds the message from the purpose of each affected trigger', async () => {
    const extra = { table: 'accounting_ledger_entries', name: 'trg_example', purpose: 'buku besar bisa tidak seimbang' };
    REQUIRED_TRIGGERS.push(extra);
    try {
      db.queryRaw.mockResolvedValue(rows({ audit_trail_append_only_row: 'O', audit_trail_append_only_truncate: 'O', [extra.name]: 'D' }));
      const r = await checkRequiredTriggers();
      expect(r.message).toBe('1 trigger database nonaktif; buku besar bisa tidak seimbang. Aktifkan lagi dengan ALTER TABLE <tabel> ENABLE TRIGGER <nama> untuk: accounting_ledger_entries.trg_example.');
      expect(db.queryRaw.mock.calls.at(-1)?.[1]).toEqual(['audit_trail', 'payment_allocations', 'document_revisions', 'accounting_ledger_entries']);
    } finally {
      REQUIRED_TRIGGERS.pop();
    }
  });

  it('points to re-running the migration SQL when triggers are both missing and disabled', async () => {
    db.queryRaw.mockResolvedValue(rows({ audit_trail_append_only_row: 'D' }));
    const r = await checkRequiredTriggers();
    expect(r.count).toBe(2);
    expect(r.message).toMatch(/^1 trigger database hilang dan 1 nonaktif;.*MIGRATION\.md/);
  });

  it('names the payment allocation history when its trigger is missing', async () => {
    db.queryRaw.mockResolvedValue(rows({ audit_trail_append_only_row: 'O', audit_trail_append_only_truncate: 'O' })
      .filter((r) => r.name !== 'payment_allocations_append_only_delete'));
    const r = await checkRequiredTriggers();
    expect(r.status).toBe('error');
    expect(r.details).toEqual([{ table: 'payment_allocations', name: 'payment_allocations_append_only_delete', problem: 'missing' }]);
    expect(r.message).toMatch(/^1 trigger database hilang; riwayat alokasi pembayaran bisa diubah\./);
  });

  it('names the document revision archive when its trigger is missing', async () => {
    db.queryRaw.mockResolvedValue(rows({ audit_trail_append_only_row: 'O', audit_trail_append_only_truncate: 'O' })
      .filter((r) => r.name !== 'document_revisions_append_only_row'));
    const r = await checkRequiredTriggers();
    expect(r.status).toBe('error');
    expect(r.details).toEqual([{ table: 'document_revisions', name: 'document_revisions_append_only_row', problem: 'missing' }]);
    expect(r.message).toMatch(/^1 trigger database hilang; arsip revisi dokumen bisa diubah\./);
  });

  it('translates the joined purposes when the triggers of every table are missing', async () => {
    db.queryRaw.mockResolvedValue([]);
    const r = await checkRequiredTriggers();
    expect(r.message).toMatch(/^5 trigger database hilang; jejak audit bisa diubah, riwayat alokasi pembayaran bisa diubah, arsip revisi dokumen bisa diubah\./);
    expect(translateMessage(r.message, 'en')).toBe('5 database triggers are missing; the audit trail and the payment allocation history can be changed, and the document revision archive can be changed. After restoring an older backup, restart the app; if the check stays red, re-run the trigger migration SQL as described in MIGRATION.md (section Migrasi trigger).');
  });

  it('has an English message for every combination of broken trigger purposes', async () => {
    // One trigger per distinct purpose; every non-empty subset of them goes missing, disabled, or both.
    const byPurpose = [...new Map(REQUIRED_TRIGGERS.map((t) => [t.purpose, t])).values()];
    const purposes = byPurpose.map((t) => t.purpose);
    for (let mask = 1; mask < 2 ** byPurpose.length; mask += 1) {
      const broken = byPurpose.filter((_, i) => mask & (2 ** i));
      for (const state of ['missing', 'disabled'] as const) {
        const brokenNames = new Set(broken.map((t) => t.name));
        db.queryRaw.mockResolvedValue(REQUIRED_TRIGGERS
          .filter((t) => state === 'disabled' || !brokenNames.has(t.name))
          .map((t) => ({ table: t.table, name: t.name, enabled: brokenNames.has(t.name) ? 'D' : 'O' })));
        const r = await checkRequiredTriggers();
        const english = translateMessage(r.message, 'en');
        expect(english, r.message).not.toBe(r.message);
        for (const purpose of purposes) expect(english, r.message).not.toContain(purpose);
      }
    }
  });
});

describe('checkRequiredConstraints', () => {
  const all = (pending: readonly string[] = []) => REQUIRED_CONSTRAINTS
    .map((c) => ({ table: c.table, name: c.name, validated: !pending.includes(c.table), definition: '' }));

  it('is ok when the four sales document total constraints exist and are validated', async () => {
    db.queryRaw.mockResolvedValue(all());
    const r = await checkRequiredConstraints();
    expect(r).toMatchObject({ name: 'Required Database Constraints', status: 'ok', count: 0, fixable: false });
    expect(db.queryRaw.mock.calls.at(-1)?.[1]).toEqual(['sales_invoices', 'quotations', 'sales_orders', 'proforma_invoices']);
  });

  it('is an error naming a missing constraint and the remedy', async () => {
    db.queryRaw.mockResolvedValue(all().filter((c) => c.table !== 'sales_orders'));
    const r = await checkRequiredConstraints();
    expect(r.status).toBe('error');
    expect(r.details).toEqual([{ table: 'sales_orders', name: 'sales_orders_grand_total_nonneg_check', problem: 'missing' }]);
    expect(r.message).toMatch(/^1 constraint database hilang; total dokumen penjualan bisa negatif\..*MIGRATION\.md/);
  });

  it('warns about each constraint that is not validated, and names the script', async () => {
    db.queryRaw.mockResolvedValue(all(['sales_invoices', 'quotations']));
    const r = await checkRequiredConstraints();
    expect(r).toMatchObject({ status: 'warning', count: 2, fixable: false });
    expect(r.details).toEqual([
      { table: 'sales_invoices', name: 'sales_invoices_grand_total_nonneg_check', problem: 'not-validated' },
      { table: 'quotations', name: 'quotations_grand_total_nonneg_check', problem: 'not-validated' },
    ]);
    expect(r.message).toMatch(/^2 aturan wajib database belum diperiksa untuk dokumen lama: .*MIGRATION\.md/);
    expect(translateMessage(r.message, 'en')).toMatch(/^2 required database rules are not checked for old documents yet: .*MIGRATION\.md/);
  });

  it('a missing constraint stays an error next to constraints that are not validated', async () => {
    db.queryRaw.mockResolvedValue(all(['sales_invoices', 'quotations', 'proforma_invoices']).filter((c) => c.table !== 'sales_orders'));
    const r = await checkRequiredConstraints();
    expect(r).toMatchObject({ status: 'error', count: 4 });
    expect(r.message).toMatch(/^1 constraint database hilang dan 3 belum divalidasi; total dokumen penjualan bisa negatif\./);
    expect(translateMessage(r.message, 'en')).toMatch(/^1 database constraints are missing and 3 are not validated yet; sales document totals can become negative\./);
  });
});
