/**
 * Integration test: the read-only controls audit (scripts/repair/e8-controls-audit.ts, core in
 * services/audit/controlsAudit.ts; plan step 8, PR-8.0b).
 *
 * Fixture year 2302, created inside one rollback transaction. No stock moves. The states the audit
 * looks for are written as rows directly: roles, users, approval rules and requests, a payment
 * request, GA vehicle service logs, cash book rows and journals (each journal balanced; ledger rows
 * only for the cash-duplicate pair, in balanced pairs). Every user outside the fixture is made
 * inactive (rolled back) so the decider checks only see fixture users. The audit then runs after
 * SET TRANSACTION READ ONLY, so any write by a section would fail the test. Assertions are limited
 * to the fixture rows (keys).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { runControlsAudit, type ControlsAuditRow, type ControlsAuditSectionResult } from '../../services/audit/controlsAudit';

const Y = 2302;
const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toLowerCase();
const at = (day: string) => new Date(`${Y}-${day}T00:00:00.000Z`);

async function mappedAccountId(tx: Tx, role: string): Promise<string> {
  const m = await tx.systemAccountMapping.findFirst({ where: { role }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  if (!m) throw new Error(`No ${role} mapping (run the seed).`);
  return m.accountId;
}

/** A role (caps, module rights) and, unless `user` is false, one active user holding it. */
async function roleWithUser(tx: Tx, name: string, opts: { superAdmin?: boolean; caps?: string[]; approvalsEdit?: boolean; user?: boolean } = {}) {
  const role = await tx.role.create({ data: {
    key: `it-ca-${name}-${tag}`, name: `IT-CA ${name}`, isSuperAdmin: opts.superAdmin ?? false,
    capabilities: { create: (opts.caps ?? []).map((capability) => ({ capability })) },
  } });
  if (opts.approvalsEdit !== undefined) {
    await tx.rolePermission.create({ data: { roleId: role.id, module: 'approvals', canView: true, canEdit: opts.approvalsEdit } });
  }
  const user = opts.user === false ? null : await tx.user.create({ data: {
    username: role.key, fullName: `IT-CA ${name} ${tag}`, email: `${role.key}@test.invalid`, passwordHash: '-', role: role.key,
  } });
  return { role, user };
}

/** Every state the audit looks for, one per cause, all under the fixture tag. */
async function buildWorld(tx: Tx) {
  const fy = await createFiscalYear(tx, { year: Y });
  const sa = await roleWithUser(tx, 'sa', { superAdmin: true });
  const dec = await roleWithUser(tx, 'dec', { caps: ['approval.decide'], approvalsEdit: true });
  const telegramOnly = await roleWithUser(tx, 'tg', { caps: ['approval.decide'], approvalsEdit: false });
  const director = await roleWithUser(tx, 'dir', { caps: ['approval.decide'], approvalsEdit: true, user: false });
  const uSa = sa.user!;
  const uDec = dec.user!;
  // May decide by its role, but its only user is the service account, which decides nothing.
  const robot = await roleWithUser(tx, 'svc', { caps: ['approval.decide'], approvalsEdit: true });
  await tx.user.update({ where: { id: robot.user!.id }, data: { isServiceAccount: true, airaTier: 'standard' } });
  // Only fixture users are active from here on (rolled back with the fixture).
  await tx.user.updateMany({ where: { isActive: true, id: { notIn: [uSa.id, uDec.id, telegramOnly.user!.id, robot.user!.id] } }, data: { isActive: false } });

  // Rules: T1 needs the director role (no user holds it) from 0, and an unknown role from 1.000.000; T2 only has an inactive rule.
  const t1 = `IT-CA-T1-${tag}`;
  const t2 = `IT-CA-T2-${tag}`;
  const rule = (documentType: string, minAmount: number, requiredRole: string, isActive = true) =>
    tx.approvalRule.create({ data: { documentType, minAmount, requiredRole, isActive } });
  const ruleDirector = await rule(t1, 0, director.role.key);
  const ruleGhost = await rule(t1, 1_000_000, `it-ca-ghost-${tag}`);
  const ruleInactive = await rule(t2, 0, dec.role.key, false);
  const rulePo = await rule('PurchaseOrder', 999_999_999_999, dec.role.key);

  const request = (n: string, data: { documentType: string; requestedBy: string; status?: string; amount?: number; approvedBy?: string; rejectedBy?: string; scheduledBy?: string; payload?: Prisma.InputJsonObject; confirmMode?: 'self' }) =>
    tx.approvalRequest.create({ data: {
      documentNumber: `REQ-${tag}-${n}`, documentType: data.documentType, requestedBy: data.requestedBy, status: data.status ?? 'Pending',
      amount: data.amount ?? 100, approvedBy: data.approvedBy, rejectedBy: data.rejectedBy, scheduledBy: data.scheduledBy, payload: data.payload,
      ...(data.confirmMode ? { confirmMode: data.confirmMode, expiresAt: at('01-16') } : {}),
      decidedAt: data.approvedBy || data.rejectedBy ? at('02-01') : null, createdAt: at('01-15'),
    } });
  // approval-queue: T1 by the super-admin needs the director role nobody holds; by the decider the super-admin can decide.
  const selfOnly = await request('SO', { documentType: t1, requestedBy: uSa.id });
  const saDecides = await request('OK', { documentType: t1, requestedBy: uDec.id });
  // The same, but the super-admin made the schedule it came from.
  const saScheduled = await request('SM', { documentType: t1, requestedBy: uDec.id, scheduledBy: uSa.id });
  // T2 (inactive rule only) by the super-admin: the decider holds approvals edit, the Telegram-only role does not count.
  const anyDecider = await request('AD', { documentType: t2, requestedBy: uSa.id });
  const t3 = `IT-CA-T3-${tag}`;
  await rule(t3, 0, robot.role.key);
  const robotOnly = await request('SV', { documentType: t3, requestedBy: uSa.id });
  // self-approved.
  const selfApproved = await request('SA', { documentType: t2, requestedBy: uDec.id, status: 'Approved', approvedBy: uDec.id });
  const selfRejected = await request('SR', { documentType: t2, requestedBy: uDec.id, status: 'Rejected', rejectedBy: uDec.id });
  const selfRevision = await request('SN', { documentType: t2, requestedBy: uDec.id, status: 'NeedsRevision', rejectedBy: uDec.id });
  const othersApproved = await request('OA', { documentType: t2, requestedBy: uDec.id, status: 'Approved', approvedBy: uSa.id });
  // aira-executing.
  const tool = { tool: 'it_tool', args: {} };
  const airaExecuting = await request('AE', { documentType: 'ai_tool:it_tool', requestedBy: uDec.id, status: 'Executing', payload: tool });
  const airaFailed = await request('AF', { documentType: 'ai_tool:it_tool', requestedBy: uDec.id, payload: { ...tool, lastError: 'timeout', lastErrorAt: `${Y}-01-15T01:00:00.000Z` } });
  const airaPending = await request('AP', { documentType: 'ai_tool:it_tool', requestedBy: uDec.id, payload: tool });
  // Run, or to be run, with the requester's own press (13.C2a).
  const ownRan = await request('OR', { documentType: 'ai_tool:it_tool', requestedBy: uDec.id, status: 'Approved', approvedBy: uDec.id, payload: tool, confirmMode: 'self' });
  const ownWaits = await request('OW', { documentType: 'ai_tool:it_tool', requestedBy: uDec.id, payload: tool, confirmMode: 'self' });

  // Accounts.
  const cashId = await mappedAccountId(tx, 'CASH');
  const arId = await mappedAccountId(tx, 'AR');
  const inventoryId = await mappedAccountId(tx, 'INVENTORY');
  const expense = await tx.account.create({ data: { name: `Beban uji ${tag}`, accountNumber: `IT-CA-${tag}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
  const customer = await tx.party.create({ data: { name: `IT-CA Customer ${tag}`, partyType: 'Customer' } });
  const supplier = await tx.party.create({ data: { name: `IT-CA Supplier ${tag}`, partyType: 'Supplier' } });
  const base = { fiscalYearId: fy.id, createdBy: uSa.id };
  const journal = (n: string, day: string, lines: { accountId: string; debit?: number; credit?: number; partyId?: string }[], status: 'Submitted' | 'Cancelled' = 'Submitted') =>
    tx.journalEntry.create({ data: {
      ...base, entryNumber: `JV-${tag}-${n}`, date: at(day), status,
      items: { create: lines.map((l) => ({ accountId: l.accountId, partyId: l.partyId ?? null, debit: l.debit ?? 0, credit: l.credit ?? 0 })) },
    }, include: { items: true } });

  // Payment request verified by its own requester, paid by a journal debiting inventory.
  const prType = await tx.paymentRequestType.create({ data: { code: `IT-CA-${tag}`, name: `IT-CA ${tag}`, kind: 'OTHER' } });
  const prJournal = await journal('PR', '03-05', [{ accountId: inventoryId, debit: 300 }, { accountId: cashId, credit: 300 }]);
  const paymentRequest = await tx.paymentRequest.create({ data: {
    number: `PR-${tag}`, requesterId: uDec.id, typeId: prType.id, payeeName: 'IT-CA', purpose: 'uji', totalAmount: 300, status: 'PAID',
    financeApprovedBy: uDec.id, financeApprovedAt: at('03-01'), journalEntryId: prJournal.id,
  } });
  // Two settlement journals crediting inventory, known only through payment_request_journals; one is cancelled.
  const settlementLines = [{ accountId: expense.id, debit: 300 }, { accountId: inventoryId, credit: 300 }];
  const settled = await journal('PS', '03-10', settlementLines);
  const settledCancelled = await journal('PX', '03-10', settlementLines, 'Cancelled');
  await tx.paymentRequestJournal.createMany({ data: [settled, settledCancelled].map((j) => ({
    paymentRequestId: paymentRequest.id, journalEntryId: j.id, kind: 'SETTLEMENT', originDay: at('03-10'), advanceAmount: 300,
  })) });

  // GA vehicle: a billed log without journal, a direct journal on AR / expense, an invoice journal cancelled while the invoice is open.
  const branch = await tx.gaBranch.create({ data: { code: `IT-CA-${tag}`, name: `IT-CA ${tag}` } });
  const category = await tx.gaAssetCategory.create({ data: { code: `IT-CA-${tag}`, name: `IT-CA ${tag}` } });
  const asset = await tx.gaAsset.create({ data: { code: `IT-CA-${tag}`, name: `B ${tag}`, categoryId: category.id, branchId: branch.id } });
  const pi = (n: string) => tx.purchaseInvoice.create({ data: {
    ...base, invoiceNumber: `PI-${tag}-${n}`, date: at('04-01'), partyId: supplier.id, status: 'Submitted', grandTotal: 500, outstanding: 500,
  } });
  const piBilled = await pi('B');
  const piCancelled = await pi('C');
  const serviceLog = (n: string, data: { purchaseInvoiceId?: string; journalEntryId?: string }) => tx.gaVehicleServiceLog.create({ data: {
    assetId: asset.id, tanggal: at('04-01'), jenisService: 'OLI', deskripsi: `Servis ${n} ${tag}`, biaya: 500, ...data,
  } });
  const logBilled = await serviceLog('B', { purchaseInvoiceId: piBilled.id });
  const directJournal = await journal('GA', '04-02', [{ accountId: arId, debit: 500, partyId: customer.id }, { accountId: expense.id, credit: 500 }]);
  await serviceLog('D', { journalEntryId: directJournal.id });
  const cancelledJournal = await journal('GC', '04-03', [{ accountId: expense.id, debit: 500 }, { accountId: arId, credit: 500, partyId: customer.id }], 'Cancelled');
  const logCancelled = await serviceLog('C', { purchaseInvoiceId: piCancelled.id, journalEntryId: cancelledJournal.id });

  // Cash book: row 1 posted to AR; row 2 (15.000.000 in on 10 Oct) already in the ledger by a manual journal; row 3 the same amount on 11 Oct.
  const draft = await tx.cashBookDraft.create({ data: {
    draftNumber: `DKB-${tag}`, title: 'IT-CA', entryDate: at('10-10'), cashAccountId: cashId, createdById: uSa.id, status: 'Posted',
  } });
  const cbAr = await journal('CB1', '10-09', [{ accountId: cashId, debit: 700 }, { accountId: arId, credit: 700, partyId: customer.id }]);
  const cbIn = await journal('CB2', '10-10', [{ accountId: cashId, debit: 15_000_000 }, { accountId: expense.id, credit: 15_000_000 }]);
  const cbNext = await journal('CB3', '10-11', [{ accountId: cashId, debit: 15_000_000 }, { accountId: expense.id, credit: 15_000_000 }]);
  const manual = await journal('M', '10-10', [{ accountId: cashId, debit: 15_000_000 }, { accountId: expense.id, credit: 15_000_000 }]);
  const row = (idx: number, day: string, amount: number, journalEntryId: string) => tx.cashBookDraftRow.create({ data: {
    draftId: draft.id, idx, rowDate: at(day), description: `Baris ${idx}`, amount, direction: 'masuk', txnType: 'pemasukan', journalEntryId,
  } });
  const rowAr = await row(1, '10-09', 700, cbAr.id);
  const rowTwin = await row(2, '10-10', 15_000_000, cbIn.id);
  const rowNext = await row(3, '10-11', 15_000_000, cbNext.id);
  for (const j of [cbIn, cbNext, manual]) {
    await tx.accountingLedgerEntry.createMany({ data: j.items.map((i) => ({
      date: j.date, accountId: i.accountId, debit: i.debit, credit: i.credit, referenceType: 'JournalEntry', referenceId: j.id, fiscalYearId: fy.id,
    })) });
  }

  return {
    sa, dec, telegramOnly, director, ruleDirector, ruleGhost, ruleInactive, rulePo, selfOnly, saDecides, saScheduled, anyDecider, robot, robotOnly, selfApproved, selfRejected,
    selfRevision, othersApproved, airaExecuting, airaFailed, airaPending, ownRan, ownWaits, paymentRequest, prJournal, settled, settledCancelled, logBilled, piBilled, directJournal, logCancelled,
    cbAr, rowAr, rowTwin, rowNext, manual,
  };
}

const sectionOf = (results: readonly ControlsAuditSectionResult[], section: string) => results.find((s) => s.id === section)!;
const causesOf = (results: readonly ControlsAuditSectionResult[], section: string, key: string): string[] =>
  sectionOf(results, section).rows.filter((r) => r.key === key).map((r) => r.cause).sort();
const rowOf = (results: readonly ControlsAuditSectionResult[], section: string, key: string, cause: string): ControlsAuditRow | undefined =>
  sectionOf(results, section).rows.find((r) => r.key === key && r.cause === cause);

d('controls audit (read-only)', () => {
  it('reports every fixture state in its section and writes nothing', async () => {
    await inRollback(async (tx) => {
      const f = await buildWorld(tx);

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const results = await runControlsAudit(tx);
      expect(results.map((s) => [s.id, s.unavailable, s.failed])).toEqual(results.map((s) => [s.id, null, null]));

      // self-approved: approved, rejected and sent back by the requester; the payment request verified by its requester.
      expect(causesOf(results, 'self-approved', f.selfApproved.id)).toEqual(['self-approved']);
      expect(causesOf(results, 'self-approved', f.selfRejected.id)).toEqual(['self-rejected']);
      expect(causesOf(results, 'self-approved', f.selfRevision.id)).toEqual(['self-revision-requested']);
      expect(causesOf(results, 'self-approved', f.othersApproved.id)).toEqual([]);
      expect(causesOf(results, 'self-approved', f.ownRan.id)).toEqual(['own-confirmation']);
      expect(causesOf(results, 'self-approved', f.paymentRequest.id)).toEqual(['payment-request-self-verified']);
      expect(rowOf(results, 'self-approved', f.selfApproved.id, 'self-approved')?.date).toBe(`${Y}-02-01`);

      // approval-queue: only the super-admin requester could decide the T1 request (director role held by no one).
      expect(rowOf(results, 'approval-queue', f.selfOnly.id, 'self-only-with-reason')?.detail).toContain(f.director.role.key);
      expect(causesOf(results, 'approval-queue', f.saDecides.id)).toEqual([]);
      expect(causesOf(results, 'approval-queue', f.saScheduled.id)).toEqual(['no-decider']);
      expect(causesOf(results, 'approval-queue', f.anyDecider.id)).toEqual([]);
      expect(causesOf(results, 'approval-queue', f.ownWaits.id)).toEqual(['own-confirmation']);
      expect(causesOf(results, 'approval-queue', f.robotOnly.id)).toEqual(['self-only-with-reason']);

      // approval-rules.
      expect(causesOf(results, 'approval-rules', f.ruleDirector.id)).toEqual(['rule-without-effect']);
      expect(causesOf(results, 'approval-rules', f.ruleGhost.id)).toEqual(['rule-unknown-role', 'rule-without-effect']);
      expect(causesOf(results, 'approval-rules', f.ruleInactive.id)).toEqual(['rule-inactive']);
      expect(causesOf(results, 'approval-rules', f.rulePo.id)).toEqual(['rule-in-effect']);
      expect(rowOf(results, 'approval-rules', f.ruleDirector.id, 'rule-without-effect')?.detail).toContain('3 open request(s)');

      // deciders.
      expect(causesOf(results, 'deciders', f.sa.role.id)).toEqual(['super-admin']);
      expect(causesOf(results, 'deciders', f.dec.role.id)).toEqual(['decider']);
      expect(causesOf(results, 'deciders', f.telegramOnly.role.id)).toEqual(['decider-without-approvals-edit']);
      for (const { role } of [f.director, f.robot]) expect(causesOf(results, 'deciders', role.id)).toEqual(['decider', 'decider-without-active-user']);

      // aira-executing.
      expect(causesOf(results, 'aira-executing', f.airaExecuting.id)).toEqual(['aira-executing']);
      expect(rowOf(results, 'aira-executing', f.airaFailed.id, 'aira-pending-after-failure')?.detail).toContain('timeout');
      expect(causesOf(results, 'aira-executing', f.airaPending.id)).toEqual([]);

      // ga-vehicle.
      expect(rowOf(results, 'ga-vehicle', f.logBilled.id, 'pi-log-without-journal')?.document).toBe(f.piBilled.invoiceNumber);
      const [arLine, expenseLine] = [...f.directJournal.items].sort((a, b) => Number(b.debit) - Number(a.debit));
      expect(causesOf(results, 'ga-vehicle', arLine!.id)).toEqual(['debit-not-expense']);
      expect(causesOf(results, 'ga-vehicle', expenseLine!.id)).toEqual(['credit-not-cash']);
      expect(rowOf(results, 'ga-vehicle', f.logCancelled.id, 'pi-journal-cancelled')?.amount).toBe('500.00');

      // control-postings: the cash book row on AR, the payment request journal on inventory.
      const cbArLine = f.cbAr.items.find((i) => Number(i.credit) > 0)!;
      expect(causesOf(results, 'control-postings', cbArLine.id)).toEqual(['cash-book-control-account']);
      expect(rowOf(results, 'control-postings', cbArLine.id, 'cash-book-control-account')?.document).toBe(`DKB-${tag} #1`);
      const prLine = f.prJournal.items.find((i) => Number(i.debit) > 0)!;
      expect(causesOf(results, 'control-postings', prLine.id)).toEqual(['payment-request-control-account']);
      const creditLine = (j: typeof f.settled) => j.items.find((i) => Number(i.credit) > 0)!.id;
      expect(rowOf(results, 'control-postings', creditLine(f.settled), 'payment-request-control-account')?.document).toBe(f.paymentRequest.number);
      expect(causesOf(results, 'control-postings', creditLine(f.settledCancelled))).toEqual([]);
      expect(causesOf(results, 'control-postings', f.cbAr.items.find((i) => Number(i.debit) > 0)!.id)).toEqual([]);

      // cash-duplicates: 15.000.000 in on 10 Oct is already in the manual journal; the same amount on 11 Oct is not.
      expect(rowOf(results, 'cash-duplicates', f.rowTwin.id, 'matches-ledger')?.detail).toContain(f.manual.entryNumber);
      expect(causesOf(results, 'cash-duplicates', f.rowTwin.id)).toEqual(['matches-ledger']);
      expect(causesOf(results, 'cash-duplicates', f.rowNext.id)).toEqual([]);
      expect(causesOf(results, 'cash-duplicates', f.rowAr.id)).toEqual([]);

      // The audit really ran read-only: the same transaction refuses a write (and is then rolled back).
      await expect(tx.$executeRaw`UPDATE roles SET name = name WHERE id = ${f.sa.role.id}`).rejects.toThrow(/read-only/);
    });
  });

  it('without an active super-admin, a request whose required role nobody holds has no decider', async () => {
    await inRollback(async (tx) => {
      const f = await buildWorld(tx);
      await tx.user.update({ where: { id: f.sa.user!.id }, data: { isActive: false } });

      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const [queue] = await runControlsAudit(tx, { only: ['approval-queue'] });
      expect(queue!.failed).toBeNull();
      expect(causesOf([queue!], 'approval-queue', f.saDecides.id)).toEqual(['no-decider']);
      expect(causesOf([queue!], 'approval-queue', f.selfOnly.id)).toEqual(['no-decider']);
      // The decider (approvals edit) can still decide the T2 request; the Telegram-only role cannot, and does not need to.
      expect(causesOf([queue!], 'approval-queue', f.anyDecider.id)).toEqual([]);
    });
  });
});
