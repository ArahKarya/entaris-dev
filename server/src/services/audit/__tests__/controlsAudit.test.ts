import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  CONTROLS_AUDIT_SECTIONS, CONTROLS_AUDIT_SECTION_IDS, controlsAuditCsv, parseControlsAuditArgs, runControlsAudit,
} from '../controlsAudit';
import { cashDuplicatesSql, controlPostingsSql, gaVehicleSql } from '../controlsAuditLedgerSql';
import { airaExecutingSql, approvalQueueSql, approvalRulesSql, decidersSql, selfApprovedSql } from '../controlsAuditSql';
import type { Tx } from '../controlsAuditTypes';

const sqlOf = (q: Prisma.Sql) => q.sql.replace(/\s+/g, ' ');
const txOf = (queryRaw: ReturnType<typeof vi.fn>, executeRaw = vi.fn()) => ({ $queryRaw: queryRaw, $executeRaw: executeRaw }) as unknown as Tx;

describe('parseControlsAuditArgs', () => {
  it('reads --out and repeatable --section, keeping each section once', () => {
    expect(parseControlsAuditArgs(['--out', 'a.csv', '--section', 'deciders', '--section', 'ga-vehicle', '--section', 'deciders']))
      .toEqual({ out: 'a.csv', sections: ['deciders', 'ga-vehicle'] });
    expect(parseControlsAuditArgs([])).toEqual({ out: null, sections: [] });
  });

  it('refuses an unknown section, a flag without a value and any other argument (no --apply)', () => {
    expect(() => parseControlsAuditArgs(['--section', 'nope'])).toThrow(/Unknown section nope \(known: self-approved, /);
    expect(() => parseControlsAuditArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseControlsAuditArgs(['--section', '--out', 'x'])).toThrow('--section needs a value');
    expect(() => parseControlsAuditArgs(['--apply'])).toThrow('Unknown argument: --apply');
  });
});

describe('section registry', () => {
  it('has the eight plan sections, in plan order', () => {
    expect(CONTROLS_AUDIT_SECTIONS.map((s) => s.id)).toEqual([...CONTROLS_AUDIT_SECTION_IDS]);
    expect(CONTROLS_AUDIT_SECTION_IDS).toEqual([
      'self-approved', 'approval-queue', 'approval-rules', 'deciders', 'aira-executing', 'ga-vehicle', 'control-postings', 'cash-duplicates',
    ]);
  });
});

describe('query builders', () => {
  it('every query is a plain SELECT (WITH or SELECT), never a write or a lock', () => {
    const all = [
      selfApprovedSql({ paymentRequests: false, ownConfirm: false }), selfApprovedSql({ paymentRequests: true, ownConfirm: true }), approvalQueueSql({ snapshot: false, ownConfirm: false, amountState: false }),
      approvalQueueSql({ snapshot: true, ownConfirm: true, amountState: true }), approvalRulesSql(), decidersSql(), airaExecutingSql(), gaVehicleSql(),
      controlPostingsSql({ requestJournals: false }), controlPostingsSql({ requestJournals: true }), cashDuplicatesSql(),
    ];
    for (const q of all) {
      const text = sqlOf(q).trim();
      expect(text).toMatch(/^(WITH|SELECT)\b/);
      expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b|FOR UPDATE/i);
    }
  });

  it('self-approved reads payment requests only when the table is there', () => {
    expect(sqlOf(selfApprovedSql({ paymentRequests: false, ownConfirm: false }))).not.toContain('payment_requests');
    expect(sqlOf(selfApprovedSql({ paymentRequests: true, ownConfirm: true }))).toContain('pr.director_approved_by = pr.requester_id');
  });

  it('approval-queue uses the 8.C1 role snapshot when present, else the matching active rule; super-admins always decide', () => {
    const before = sqlOf(approvalQueueSql({ snapshot: false, ownConfirm: false, amountState: false }));
    expect(before).not.toContain('ar.required_role');
    expect(before).toContain('ru.min_amount <= COALESCE(ar.amount, 0)) ORDER BY (ru.document_type = ar.document_type) DESC, ru.min_amount DESC');
    expect(sqlOf(approvalQueueSql({ snapshot: true, ownConfirm: true, amountState: true }))).toContain('COALESCE(ar.required_role, (SELECT ru.required_role');
    expect(before).toContain('d.id <> q.requested_by');
    expect(before).toContain('r.is_super_admin OR');
    expect(approvalQueueSql({ snapshot: false, ownConfirm: false, amountState: false }).values).toEqual(expect.arrayContaining(['approval.decide', 'approvals', 'Pending', 'NeedsRevision']));
  });

  it('read confirm_mode only when the column is there (13.C2a)', () => {
    for (const build of [(ownConfirm: boolean) => selfApprovedSql({ paymentRequests: false, ownConfirm }), (ownConfirm: boolean) => approvalQueueSql({ snapshot: true, ownConfirm, amountState: true })]) {
      expect(sqlOf(build(false))).not.toContain('confirm_mode');
      expect(sqlOf(build(true))).toContain('ar.confirm_mode IS NOT NULL');
    }
  });

  it('approval-queue reads amount_state only when the column is there (13.A1a)', () => {
    for (const amountState of [false, true]) {
      const query = approvalQueueSql({ snapshot: true, ownConfirm: true, amountState });
      expect(sqlOf(query).includes('amount_state')).toBe(amountState);
      expect(query.values).toContain('AiraRequest');
    }
  });

  it('approval-rules binds the document types whose rules take effect today', () => {
    expect(approvalRulesSql().values).toEqual(expect.arrayContaining(['PurchaseOrder', 'PaymentRequest', 'AiraRequest']));
  });

  it('control-postings binds the control and tax roles; ga-vehicle and cash-duplicates bind CASH', () => {
    expect(controlPostingsSql({ requestJournals: true }).values).toEqual(expect.arrayContaining(['AR', 'AP', 'VENDOR_DEPOSIT', 'CUSTOMER_DEPOSIT', 'ACCRUED_PAYABLE', 'INVENTORY', 'TAX_INPUT', 'TAX_OUTPUT']));
    expect(gaVehicleSql().values).toContain('CASH');
    expect(sqlOf(cashDuplicatesSql())).toContain('o.reference_id <> r.journal_entry_id');
  });
});

describe('control-postings settlements', () => {
  it('come from payment_request_journals when the table is there, else from settlement_journal_id', () => {
    const table = sqlOf(controlPostingsSql({ requestJournals: true }));
    expect(table).toContain('FROM payment_request_journals');
    expect(table).not.toContain('settlement_journal_id');
    const older = sqlOf(controlPostingsSql({ requestJournals: false }));
    expect(older).toContain('settlement_journal_id');
    expect(older).not.toContain('payment_request_journals');
  });
});

describe('runControlsAudit', () => {
  it('reports a section whose columns are missing as not available and does not run it', async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ name: 'cash_book_draft_rows.journal_entry_id' }]);
    const results = await runControlsAudit(txOf(queryRaw), { only: ['cash-duplicates'] });
    expect(results).toEqual([{
      id: 'cash-duplicates', title: CONTROLS_AUDIT_SECTIONS.at(-1)!.title,
      unavailable: ['cash_book_drafts.cash_account_id', 'cash_book_draft_rows.direction'], failed: null, rows: [],
    }]);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('runs approval-queue without the snapshot when the column is missing and maps the date to the business day', async () => {
    const present = ['requested_by', 'rejected_by', 'decided_at'].map((c) => ({ name: `approval_requests.${c}` }))
      .concat([{ name: 'roles.is_super_admin' }, { name: 'role_capabilities.capability' }, { name: 'role_permissions.can_edit' }, { name: 'approval_rules.required_role' }]);
    const queryRaw = vi.fn()
      .mockResolvedValueOnce(present)
      .mockResolvedValueOnce([{
        key: 'r-1', document: 'PO-1', date: new Date('2302-03-01T17:30:00.000Z'), who: 'Admin', amount: '5.00', cause: 'self-only-with-reason', detail: 'd',
      }]);
    const [result] = await runControlsAudit(txOf(queryRaw), { only: ['approval-queue'] });
    expect(result!.unavailable).toBeNull();
    expect(result!.rows).toEqual([{
      section: 'approval-queue', key: 'r-1', document: 'PO-1', date: '2302-03-02', who: 'Admin', amount: '5.00', cause: 'self-only-with-reason', detail: 'd',
    }]);
    expect(sqlOf(queryRaw.mock.calls[1]![0] as Prisma.Sql)).not.toContain('ar.required_role');
  });

  it('a failing section rolls back to its savepoint and reports the database message', async () => {
    const present = ['roles.is_super_admin', 'role_capabilities.capability', 'role_permissions.can_edit'].map((name) => ({ name }));
    const queryRaw = vi.fn().mockResolvedValueOnce(present).mockRejectedValueOnce(new Error('column  "x"\n does not exist'));
    const executeRaw = vi.fn();
    const [result] = await runControlsAudit(txOf(queryRaw, executeRaw), { only: ['deciders'] });
    expect(result).toMatchObject({ id: 'deciders', unavailable: null, failed: 'column "x" does not exist', rows: [] });
    expect(executeRaw.mock.calls.map((c) => (c[0] as readonly string[]).join(''))).toEqual([
      'SAVEPOINT controls_audit_section', 'ROLLBACK TO SAVEPOINT controls_audit_section',
    ]);
  });
});

describe('controlsAuditCsv', () => {
  it('writes the header, the rows, and one row per unavailable or failed section', () => {
    const csv = controlsAuditCsv([
      { id: 'deciders', title: 't', unavailable: null, failed: null, rows: [
        { section: 'deciders', cause: 'super-admin', key: 'role-1', document: 'Admin', date: null, who: 'Administrator', amount: null, detail: '1 active user(s): A, B' },
      ] },
      { id: 'ga-vehicle', title: 't', unavailable: ['ga_vehicle_service_logs.source'], failed: null, rows: [] },
      { id: 'cash-duplicates', title: 't', unavailable: null, failed: 'boom', rows: [] },
    ]);
    expect(csv.split('\n')).toEqual([
      'section,cause,key,document,date,who,amount,detail',
      'deciders,super-admin,role-1,Admin,,Administrator,,"1 active user(s): A, B"',
      'ga-vehicle,not-available,,,,,,missing columns: ga_vehicle_service_logs.source',
      'cash-duplicates,failed,,,,,,boom',
      '',
    ]);
  });
});
