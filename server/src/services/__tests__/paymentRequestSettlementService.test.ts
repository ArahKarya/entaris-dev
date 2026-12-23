import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/documentNumber', () => ({
  generateDocumentNumber: vi.fn(async (_tx, prefix: string) => `${prefix}-202610-0001`),
  reserveDocumentNumbers: vi.fn(async (_tx, requests: Array<{ prefix: string; date: Date }>) =>
    requests.map((r, i) => [`${r.prefix}-${r.date.toISOString().slice(0, 7).replace('-', '')}-000${i + 1}`])),
}));
// postJournalInTx wraps the one posting function; this fake hands its lines to journalEntry.create
// so the tests read the posted items there. postJournal itself is covered by its own tests.
vi.mock('../ledger/postJournal', () => ({
  postJournal: vi.fn(async (tx: any, input: any) => ({
    journal: await tx.journalEntry.create({ data: { items: { create: input.lines } } }),
    fiscalYear: { id: input.expectFiscalYearId },
  })),
}));
vi.mock('../ledger/cancelJournals', () => ({ cancelJournalsInTx: vi.fn(async () => []) }));

import { cancelJournalsInTx } from '../ledger/cancelJournals';
import { EMPLOYEE_REGISTER_RULE, PAYMENT_REQUEST_RULE } from '../ledger/accountGuard';
import { postJournal } from '../ledger/postJournal';
import {
  approveSettlementInTx,
  cancelSettlementPostingInTx,
  postSettlementInTx,
  previewSettlementInTx,
  returnSettlementInTx,
  saveSettlementDraftInTx,
  submitSettlementInTx,
} from '../paymentRequestSettlementService';
import type { Actor } from '../paymentRequestRules';

const finance: Actor = { id: 'u-fin', role: 'Accountant', isSuperAdmin: false, isFinance: true };
const requester: Actor = { id: 'u-req', role: 'StaffProduksi', isSuperAdmin: false, isFinance: false };
const supervisor: Actor = { id: 'u-sup', role: 'Viewer', isSuperAdmin: false, isFinance: false };

/** Every posting and preview gets its clock: 20 Oct 2026, 10:00 WIB. */
const at = { now: new Date('2026-10-20T03:00:00.000Z') };

function makeRequest(over: Record<string, unknown> = {}) {
  return {
    id: 'pr-1',
    number: 'PP-202610-0001',
    status: 'PAID',
    requesterId: 'u-req',
    supervisorId: 'u-sup',
    settlementSupervisorId: 'u-sup',
    directorRole: null,
    totalAmount: { toString: () => '1000000' },
    purpose: 'Dinas ke Surabaya',
    settlementStatus: 'OPEN',
    settlementRealized: null,
    settlementJournalId: null,
    journalEntryId: 'je-pay',
    paymentDate: new Date('2026-10-05T00:00:00.000Z'),
    type: { kind: 'TRAVEL', requiresSettlement: true, defaultExpenseAccountId: null },
    ...over,
  };
}

type Row = { id: string; description: string; amount: string; expenseAccountId: string | null; lineNo?: number; expenseDate?: Date | null };
const oct6 = new Date('2026-10-06T00:00:00.000Z');

function makeTx(pr: ReturnType<typeof makeRequest>, opts: { lines?: Row[]; fiscalYear?: object | null; claimCount?: number; supervisor?: object | null } = {}) {
  const lines: Row[] = opts.lines ?? [{ id: 's1', description: 'Tiket', amount: '700000', expenseAccountId: 'acc-6.10', expenseDate: oct6 }];
  const fiscalYear = {
    findFirst: vi.fn(async () => (opts.fiscalYear === undefined ? { id: 'fy-2026' } : opts.fiscalYear)),
    findUnique: vi.fn(async (): Promise<{ id: string; name: string; isClosed: boolean } | null> => ({ id: 'fy-2026', name: '2026', isClosed: false })),
  };
  const journalCreate = vi.fn(async ({ data }: { data: { items: { create: Array<Record<string, number | string>> } } }) => ({
    id: 'je-set',
    entryNumber: 'JV-202610-0001',
    items: data.items.create.map((i, n) => ({ id: `ji-${n}`, ...i })),
  }));
  return {
    paymentRequest: {
      findUnique: vi.fn(async () => pr),
      findUniqueOrThrow: vi.fn(async () => ({ ...pr, settlementRealized: lines.reduce((t, l) => t + Number(l.amount), 0).toFixed(2) })),
      updateMany: vi.fn(async (_args: { where: Record<string, unknown>; data: Record<string, unknown> }) => ({ count: opts.claimCount ?? 1 })),
      update: vi.fn(async () => pr),
    },
    paymentRequestJournal: { create: vi.fn(async (_args: { data: Record<string, unknown> }) => ({})) },
    paymentRequestLine: { findMany: vi.fn(async () => [{ id: 'p1', expenseAccountId: 'acc-6.20' }]) },
    paymentRequestSettlementLine: {
      findMany: vi.fn(async () => lines.map((l, i) => ({ lineNo: i + 1, ...l, amount: { toString: () => l.amount } }))),
      deleteMany: vi.fn(async () => ({ count: lines.length })),
      createMany: vi.fn(async (_args: { data: Array<Record<string, unknown>> }) => ({ count: 1 })),
      update: vi.fn(async () => ({})),
    },
    paymentRequestHistory: { create: vi.fn(async (_args: { data: Record<string, unknown> }) => ({})) },
    user: { findUnique: vi.fn(async () => ({ supervisor: opts.supervisor === undefined ? { id: 'u-sup', isActive: true } : opts.supervisor })) },
    journalItem: { findFirst: vi.fn(async () => ({ accountId: 'acc-adv', journalEntry: { createdAt: new Date('2026-10-05T03:00:00.000Z') } })) },
    account: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        isGroup: false,
        isActive: true,
        accountNumber: where.id === 'acc-cash' ? '1.1.2' : '6.10',
        accountType: where.id === 'acc-cash' ? 'ASSET' : 'EXPENSE',
        name: 'x',
      })),
      findMany: vi.fn(async (): Promise<Array<{ id: string; accountNumber: string; name: string; isGroup?: boolean; isActive?: boolean }>> => []),
    },
    systemAccountMapping: {
      count: vi.fn(async () => 1),
      findFirst: vi.fn(async ({ where }: { where: { role: string } }) => (where.role === 'EMPLOYEE_ADVANCE' ? { accountId: 'acc-adv' } : null)),
      // loadControlAccountMap (expense account check): no control mappings unless a test sets them.
      findMany: vi.fn(async (): Promise<Array<{ role: string; accountId: string }>> => []),
    },
    inventoryItem: { findMany: vi.fn(async () => []) },
    fiscalYear,
    // assertPeriodOpen's FOR SHARE row read: the committed isClosed of whatever findUnique returns.
    $queryRaw: vi.fn(async () => {
      const fy = await fiscalYear.findUnique();
      return fy ? [{ is_closed: fy.isClosed }] : [];
    }),
    systemAccountRoleMove: { findMany: vi.fn(async () => []) },
    fixedAsset: { findMany: vi.fn(async () => []) },
    journalEntry: {
      create: journalCreate,
      findUnique: vi.fn(async () => ({ fiscalYearId: 'fy-2026', date: new Date('2026-03-10T00:00:00Z') })),
      // Role trail (no reclass) and the settlement's active journals.
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    accountingLedgerEntry: { createMany: vi.fn(async () => ({ count: 2 })) },
  };
}
const asTx = (tx: unknown) => tx as Parameters<typeof submitSettlementInTx>[0];
const claimed = (tx: ReturnType<typeof makeTx>) => tx.paymentRequest.updateMany.mock.calls[0]![0];
const journalItems = (tx: ReturnType<typeof makeTx>) => tx.journalEntry.create.mock.calls[0]![0].data.items.create;

beforeEach(() => vi.clearAllMocks());

describe('settlement state machine', () => {
  it('save draft keeps the status, fills the default account from the planned line and replaces the lines', async () => {
    const tx = makeTx(makeRequest());
    tx.account.findMany.mockResolvedValue([{ id: 'acc-6.20', accountNumber: '6.20', name: 'x', isGroup: false, isActive: true }]);
    await saveSettlementDraftInTx(asTx(tx), 'pr-1', requester, {
      note: 'Selesai',
      deadline: '2026-10-25',
      lines: [{ description: 'Tiket', amount: 700000, plannedLineId: 'p1', category: 'TRANSPORT' }],
    });
    expect(claimed(tx).where).toEqual({ id: 'pr-1', status: 'PAID', settlementStatus: { in: ['OPEN'] } });
    expect(claimed(tx).data).not.toHaveProperty('settlementStatus');
    expect(tx.paymentRequestSettlementLine.createMany.mock.calls[0]![0].data[0]).toMatchObject({ expenseAccountId: 'acc-6.20', category: 'TRANSPORT' });
  });

  it('save draft leaves the account empty when the default of the planned line is a closed register account', async () => {
    const tx = makeTx(makeRequest());
    tx.account.findMany.mockResolvedValue([{ id: 'acc-6.20', accountNumber: '1.8', name: 'x', isGroup: false, isActive: true }]);
    tx.systemAccountMapping.findMany.mockResolvedValue([{ role: 'PROJECT_GUARANTEE', accountId: 'acc-6.20' }]);
    await saveSettlementDraftInTx(asTx(tx), 'pr-1', requester, { lines: [{ description: 'Jaminan', amount: 700000, plannedLineId: 'p1' }] });
    expect(tx.paymentRequestSettlementLine.createMany.mock.calls[0]![0].data[0]).toMatchObject({ expenseAccountId: null });
  });

  it('only the requester can save the draft, and not while it waits for approval', async () => {
    await expect(saveSettlementDraftInTx(asTx(makeTx(makeRequest())), 'pr-1', supervisor, { lines: [] })).rejects.toThrow(/pengaju/);
    await expect(saveSettlementDraftInTx(asTx(makeTx(makeRequest({ settlementStatus: 'SUBMITTED' }))), 'pr-1', requester, { lines: [] })).rejects.toThrow(/diubah/);
  });

  it('submit with a supervisor → SUBMITTED, snapshot supervisor, notify them', async () => {
    const tx = makeTx(makeRequest());
    const out = await submitSettlementInTx(asTx(tx), 'pr-1', requester);
    expect(claimed(tx).data).toMatchObject({ settlementStatus: 'SUBMITTED', settlementSupervisorId: 'u-sup', settlementRealized: '700000.00' });
    expect(out.events[0]).toMatchObject({ kind: 'settlement_pending_supervisor', supervisorId: 'u-sup', amount: 700000 });
    expect(tx.paymentRequestHistory.create.mock.calls[0]![0].data).toMatchObject({ action: 'SETTLE_SUBMIT', fromStatus: 'OPEN', toStatus: 'SUBMITTED' });
  });

  it('submit without a supervisor goes straight to finance; resubmit after REVISION works', async () => {
    const tx = makeTx(makeRequest({ settlementStatus: 'REVISION' }), { supervisor: null });
    const out = await submitSettlementInTx(asTx(tx), 'pr-1', requester);
    expect(claimed(tx).data).toMatchObject({ settlementStatus: 'PENDING_FINANCE', settlementSupervisorId: null });
    expect(out.events[0]!.kind).toBe('settlement_pending_finance');
  });

  it('submit refuses a line without an expense date', async () => {
    const tx = makeTx(makeRequest(), { lines: [
      { id: 's1', description: 'Tiket', amount: '1', expenseAccountId: null, expenseDate: oct6 }, { id: 's2', description: 'Makan', amount: '1', expenseAccountId: null },
    ] });
    await expect(submitSettlementInTx(asTx(tx), 'pr-1', requester)).rejects.toMatchObject({ code: 'PR_EXPENSE_DATE_REQUIRED', message: expect.stringContaining('baris 2') });
    expect(tx.paymentRequest.updateMany).not.toHaveBeenCalled();
  });

  it('submit refuses an empty settlement and a non-requester', async () => {
    await expect(submitSettlementInTx(asTx(makeTx(makeRequest(), { lines: [] })), 'pr-1', requester)).rejects.toThrow(/minimal satu/);
    await expect(submitSettlementInTx(asTx(makeTx(makeRequest())), 'pr-1', finance)).rejects.toThrow(/pengaju/);
  });

  it('a lost race (claim count 0) is reported as a stale status', async () => {
    await expect(submitSettlementInTx(asTx(makeTx(makeRequest(), { claimCount: 0 })), 'pr-1', requester)).rejects.toThrow(/sudah berubah/);
  });

  it('supervisor approves → PENDING_FINANCE; the claim is conditional on SUBMITTED', async () => {
    const tx = makeTx(makeRequest({ settlementStatus: 'SUBMITTED' }));
    const out = await approveSettlementInTx(asTx(tx), 'pr-1', supervisor, 'OK');
    expect(claimed(tx).where.settlementStatus).toEqual({ in: ['SUBMITTED'] });
    expect(claimed(tx).data).toMatchObject({ settlementStatus: 'PENDING_FINANCE', settlementLastNote: 'OK' });
    expect(out.events[0]!.kind).toBe('settlement_pending_finance');
  });

  it('self-approval is blocked at both steps, even for finance', async () => {
    const own = makeRequest({ settlementStatus: 'SUBMITTED', requesterId: 'u-sup' });
    await expect(approveSettlementInTx(asTx(makeTx(own)), 'pr-1', supervisor)).rejects.toThrow(/sendiri/);
    const ownFin = makeRequest({ settlementStatus: 'PENDING_FINANCE', requesterId: 'u-fin' });
    const tx = makeTx(ownFin);
    await expect(postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10', cashAccountId: 'acc-cash' }, at)).rejects.toThrow(/sendiri/);
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
  });

  it('a stranger cannot approve; finance cannot skip the supervisor step', async () => {
    const r = makeRequest({ settlementStatus: 'SUBMITTED' });
    await expect(approveSettlementInTx(asTx(makeTx(r)), 'pr-1', { ...supervisor, id: 'u-other' })).rejects.toThrow(/atasan/);
    await expect(approveSettlementInTx(asTx(makeTx(r)), 'pr-1', finance)).rejects.toThrow(/atasan/);
  });

  it('return for revision needs a reason and goes to REVISION', async () => {
    const r = makeRequest({ settlementStatus: 'PENDING_FINANCE' });
    await expect(returnSettlementInTx(asTx(makeTx(r)), 'pr-1', finance, 'x')).rejects.toThrow(/Alasan/);
    const tx = makeTx(r);
    const out = await returnSettlementInTx(asTx(tx), 'pr-1', finance, 'Nota kurang jelas');
    expect(claimed(tx).data).toMatchObject({ settlementStatus: 'REVISION', settlementLastNote: 'Nota kurang jelas' });
    expect(out.events[0]).toMatchObject({ kind: 'settlement_revision' });
  });
});

describe('postSettlementInTx', () => {
  const pending = () => makeRequest({ settlementStatus: 'PENDING_FINANCE' });

  it('R < A: returns the rest in cash — one balanced journal, advance cleared in full', async () => {
    const tx = makeTx(pending()); // R = 700.000, A = 1.000.000
    const out = await postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10', cashAccountId: 'acc-cash', reference: 'SETOR-1' }, at);
    const items = journalItems(tx) as Array<{ accountId: string; debit: number; credit: number }>;
    expect(items.reduce((s, i) => s + i.debit, 0)).toBe(items.reduce((s, i) => s + i.credit, 0));
    expect(items.find((i) => i.accountId === 'acc-cash')).toMatchObject({ debit: 300000, credit: 0 });
    expect(items.filter((i) => i.accountId === 'acc-adv').reduce((s, i) => s + i.credit, 0)).toBe(1_000_000);
    expect(claimed(tx).where.settlementStatus).toEqual({ in: ['PENDING_FINANCE'] });
    expect(claimed(tx).data).toMatchObject({ settlementStatus: 'SETTLED', settlementCashAccountId: 'acc-cash', settlementReference: 'SETOR-1', settlementRealized: '700000.00' });
    expect(tx.paymentRequest.update).toHaveBeenCalledWith({ where: { id: 'pr-1' }, data: { settlementJournalId: 'je-set' } });
    // The row carries the whole advance, spent part and remainder, not the money spent.
    expect(tx.paymentRequestJournal.create.mock.calls).toEqual([[{ data: {
      paymentRequestId: 'pr-1', journalEntryId: 'je-set', kind: 'SETTLEMENT', originDay: new Date('2026-10-10T00:00:00.000Z'), advanceAmount: '1000000.00',
    } }]]);
    expect(out.events[0]).toMatchObject({ kind: 'settlement_settled', amount: 700000 });
  });

  it('R = A: no cash line and no cash account needed', async () => {
    const tx = makeTx(pending(), { lines: [{ id: 's1', description: 'Tiket', amount: '1000000', expenseAccountId: 'acc-6.10' }] });
    await postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10' }, at);
    expect(journalItems(tx)).toEqual([
      expect.objectContaining({ accountId: 'acc-6.10', debit: 1_000_000 }),
      expect.objectContaining({ accountId: 'acc-adv', credit: 1_000_000 }),
    ]);
    expect(claimed(tx).data.settlementCashAccountId).toBeNull();
  });

  it('R > A: kurang bayar is paid from the chosen cash account', async () => {
    const tx = makeTx(pending(), { lines: [{ id: 's1', description: 'Tiket', amount: '1300000', expenseAccountId: 'acc-6.10' }] });
    await postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10', cashAccountId: 'acc-cash' }, at);
    const items = journalItems(tx) as Array<{ accountId: string; debit: number; credit: number }>;
    expect(items.find((i) => i.accountId === 'acc-cash')).toMatchObject({ debit: 0, credit: 300000 });
    expect(items.find((i) => i.accountId === 'acc-6.10')).toMatchObject({ debit: 1_300_000 });
    expect(tx.paymentRequestJournal.create.mock.calls[0]![0].data).toMatchObject({ advanceAmount: '1000000.00' });
  });

  it('requires the cash account when R ≠ A — nothing is posted', async () => {
    const tx = makeTx(pending());
    await expect(postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10' }, at)).rejects.toThrow(/kas\/bank/);
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
    expect(tx.paymentRequest.updateMany).not.toHaveBeenCalled();
  });

  it('finance fills a missing expense account in the same step', async () => {
    const tx = makeTx(pending(), { lines: [{ id: 's1', description: 'Tiket', amount: '1000000', expenseAccountId: null }] });
    await postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10', lineAccounts: [{ id: 's1', expenseAccountId: 'acc-6.10' }] }, at);
    expect(tx.paymentRequestSettlementLine.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { expenseAccountId: 'acc-6.10' } });
    expect(journalItems(tx)[0]).toMatchObject({ accountId: 'acc-6.10', debit: 1_000_000 });
  });

  it('refuses a control account picked as expense account (ACCOUNT_CONTROL) — nothing is posted', async () => {
    const tx = makeTx(pending(), { lines: [{ id: 's1', description: 'Tiket', amount: '1000000', expenseAccountId: null }] });
    tx.systemAccountMapping.findMany = vi.fn(async () => [{ role: 'CUSTOMER_DEPOSIT', accountId: 'acc-cdep' }]);
    tx.account.findMany = vi.fn(async () => [
      { id: 'acc-cdep', accountNumber: '2.1.2', name: 'Uang Muka Customer', rootType: 'LIABILITY', isGroup: false, isActive: true },
    ] as never);
    await expect(
      postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10', lineAccounts: [{ id: 's1', expenseAccountId: 'acc-cdep' }] }, at),
    ).rejects.toMatchObject({ code: 'ACCOUNT_CONTROL', message: expect.stringContaining('Uang Muka Customer') });
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
    expect(tx.paymentRequest.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a settlement dated in a closed fiscal period — nothing is posted', async () => {
    const tx = makeTx(pending(), { fiscalYear: null });
    await expect(postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2025-12-31', cashAccountId: 'acc-cash' }, at)).rejects.toThrow(/Tahun buku|sebelum tanggal pembayaran/);
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
    const missing = makeTx(pending(), { fiscalYear: null });
    await expect(postSettlementInTx(asTx(missing), 'pr-1', finance, { settlementDate: '2026-10-10', cashAccountId: 'acc-cash' }, at)).rejects.toMatchObject({ code: 'FISCAL_YEAR_MISSING' });
    expect(missing.journalEntry.create).not.toHaveBeenCalled();
    // The year row closes between the read of the posting day and the period guard.
    const closed = makeTx(pending());
    closed.fiscalYear.findUnique = vi.fn(async () => ({ id: 'fy-2026', name: '2026', isClosed: true }));
    await expect(postSettlementInTx(asTx(closed), 'pr-1', finance, { settlementDate: '2026-10-10', cashAccountId: 'acc-cash' }, at)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    expect(closed.journalEntry.create).not.toHaveBeenCalled();
  });

  it('refuses a settlement date that has not come yet', async () => {
    const tx = makeTx(pending());
    await expect(postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-21', cashAccountId: 'acc-cash' }, at)).rejects.toMatchObject({ code: 'PERIOD_LOCKED' });
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
    expect(tx.paymentRequest.updateMany).not.toHaveBeenCalled();
  });

  it('refuses it also when no journal falls on that day, and the preview says so', async () => {
    // Everything spent in September, nothing left over: the only journal is dated 30 September.
    const september = () => makeTx(makeRequest({ settlementStatus: 'PENDING_FINANCE', paymentDate: new Date('2026-09-05T00:00:00.000Z') }), {
      lines: [{ id: 's1', description: 'Tiket', amount: '1000000', expenseAccountId: 'acc-6.10', expenseDate: new Date('2026-09-10T00:00:00.000Z') }],
    });
    const message = 'Tanggal pertanggungjawaban 2026-12-10 tidak boleh sesudah hari ini (2026-10-20).';
    const tx = september();
    await expect(postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-12-10' }, at)).rejects.toMatchObject({ code: 'PERIOD_LOCKED', message });
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
    expect(tx.paymentRequest.updateMany).not.toHaveBeenCalled();
    const preview = await previewSettlementInTx(asTx(september()), 'pr-1', { settlementDate: '2026-12-10' }, at);
    expect(preview.journals.map((j) => j.day)).toEqual(['2026-09-30']);
    expect(preview.problems).toEqual([message]);
    // Today itself is fine.
    await postSettlementInTx(asTx(september()), 'pr-1', finance, { settlementDate: '2026-10-20' }, at);
  });

  it('one journal per expense month, with reserved numbers, source keys and rows; the last one is the settlement journal', async () => {
    const tx = makeTx(makeRequest({ settlementStatus: 'PENDING_FINANCE', paymentDate: new Date('2026-09-05T00:00:00.000Z') }), { lines: [
      { id: 's1', description: 'Tiket', amount: '600000', expenseAccountId: 'acc-6.10', expenseDate: new Date('2026-09-10T00:00:00.000Z') },
      { id: 's2', description: 'Makan', amount: '400000', expenseAccountId: 'acc-6.10', expenseDate: oct6 },
    ] });
    let n = 0;
    tx.journalEntry.create = vi.fn(async () => ({ id: `je-${(n += 1)}`, entryNumber: `JV-${n}`, items: [] })) as never;
    const out = await postSettlementInTx(asTx(tx), 'pr-1', finance, { settlementDate: '2026-10-10' }, at);
    const posted = vi.mocked(postJournal).mock.calls.map(([, input]) => input);
    expect(posted.map((p) => [p.date.toISOString().slice(0, 10), p.entryNumber, p.sourceKey])).toEqual([
      ['2026-09-30', 'JV-202609-0001', 'PAYMENT_REQUEST_SETTLEMENT:pr-1:2026-09-30'],
      ['2026-10-10', 'JV-202610-0002', 'PAYMENT_REQUEST_SETTLEMENT:pr-1:2026-10-10'],
    ]);
    expect(posted[0]).toMatchObject({ accountRule: PAYMENT_REQUEST_RULE, lineRules: new Map([['acc-adv', EMPLOYEE_REGISTER_RULE]]) });
    expect(tx.paymentRequestJournal.create.mock.calls.map(([a]) => [a.data.journalEntryId, a.data.advanceAmount])).toEqual([['je-1', '600000.00'], ['je-2', '400000.00']]);
    expect(tx.paymentRequest.update).toHaveBeenCalledWith({ where: { id: 'pr-1' }, data: { settlementJournalId: 'je-2' } });
    expect(tx.paymentRequestHistory.create.mock.calls[0]![0].data.note).toBe('JV-1, JV-2');
    expect(out.events.map((e) => e.kind)).toEqual(['settlement_settled']);
  });

  it('refuses a date before the advance was paid and posting before supervisor approval', async () => {
    await expect(postSettlementInTx(asTx(makeTx(pending())), 'pr-1', finance, { settlementDate: '2026-10-01', cashAccountId: 'acc-cash' }, at)).rejects.toThrow(/sebelum tanggal pembayaran/);
    await expect(
      postSettlementInTx(asTx(makeTx(makeRequest({ settlementStatus: 'SUBMITTED' }))), 'pr-1', finance, { settlementDate: '2026-10-10', cashAccountId: 'acc-cash' }, at),
    ).rejects.toThrow(/atasan/);
  });

  it('only finance posts', async () => {
    await expect(postSettlementInTx(asTx(makeTx(pending())), 'pr-1', supervisor, { settlementDate: '2026-10-10', cashAccountId: 'acc-cash' }, at)).rejects.toThrow(/Keuangan/);
  });
});

describe('previewSettlementInTx', () => {
  it('returns the DR/CR preview with labels and flags missing cash, without writing anything', async () => {
    const tx = makeTx(makeRequest({ settlementStatus: 'PENDING_FINANCE' }));
    tx.account.findMany = vi.fn(async () => [{ id: 'acc-6.10', accountNumber: '6.10', name: 'Beban Perjalanan' }, { id: 'acc-adv', accountNumber: '1.5.6', name: 'Uang Muka Karyawan' }]);
    const p = await previewSettlementInTx(asTx(tx), 'pr-1', {}, at);
    expect(p).toMatchObject({ mode: 'RETURN', realized: 700000, advance: 1_000_000, cashRequired: true });
    expect(p.problems.join(' ')).toMatch(/kas\/bank/);
    expect(p.lines.find((l) => l.accountId === 'acc-adv')?.accountLabel).toBe('1.5.6 · Uang Muka Karyawan');
    expect(tx.journalEntry.create).not.toHaveBeenCalled();
    expect(tx.paymentRequest.updateMany).not.toHaveBeenCalled();
  });
});

describe('cancelSettlementPostingInTx', () => {
  const settled = () => makeRequest({ settlementStatus: 'SETTLED', settlementJournalId: 'je-set' });
  const journalOf = (id: string, day: string) => ({ id, fiscalYearId: 'fy-2026', date: new Date(`${day}T00:00:00.000Z`), items: [] });
  const withJournals = (tx: ReturnType<typeof makeTx>) => {
    tx.journalEntry.findMany = vi.fn(async () => [journalOf('je-1', '2026-09-30'), journalOf('je-set', '2026-10-10')]);
    return tx;
  };

  it('voids every journal with the user and reason, and returns to PENDING_FINANCE', async () => {
    const tx = withJournals(makeTx(settled()));
    const out = await cancelSettlementPostingInTx(asTx(tx), 'pr-1', finance, 'Salah akun');
    const [, journals, options] = vi.mocked(cancelJournalsInTx).mock.calls[0]!;
    expect(journals.map((j) => j.id)).toEqual(['je-1', 'je-set']);
    expect(options).toEqual({ label: 'jurnal', trail: { cancelledById: 'u-fin', cancelReason: 'Salah akun' } });
    expect(claimed(tx).where.settlementStatus).toEqual({ in: ['SETTLED'] });
    expect(claimed(tx).data).toMatchObject({ settlementStatus: 'PENDING_FINANCE', settledAt: null, settlementJournalId: null });
    expect(out.events[0]!.kind).toBe('settlement_posting_cancelled');
  });

  it('refuses when a journal year is closed, for non-finance, and when not settled', async () => {
    const closed = withJournals(makeTx(settled()));
    closed.fiscalYear.findUnique = vi.fn(async () => ({ id: 'fy-2025', name: '2025', isClosed: true }));
    await expect(cancelSettlementPostingInTx(asTx(closed), 'pr-1', finance, 'Salah akun')).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    expect(closed.paymentRequest.updateMany).not.toHaveBeenCalled();
    expect(cancelJournalsInTx).not.toHaveBeenCalled();
    await expect(cancelSettlementPostingInTx(asTx(makeTx(settled())), 'pr-1', supervisor, 'Salah akun')).rejects.toThrow(/Keuangan/);
    await expect(cancelSettlementPostingInTx(asTx(makeTx(makeRequest({ settlementStatus: 'PENDING_FINANCE' }))), 'pr-1', finance, 'Salah akun')).rejects.toThrow(/belum diposting/);
  });
});
