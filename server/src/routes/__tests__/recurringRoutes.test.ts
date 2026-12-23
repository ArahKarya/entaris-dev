import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const CTRL = '33333333-3333-4333-8333-333333333333';
const TMPL = 'tmpl-1';

const db = vi.hoisted(() => {
  const tx: any = {
    recurringTemplate: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), create: vi.fn() },
    account: { findMany: vi.fn() },
    systemAccountMapping: { findMany: vi.fn() },
    inventoryItem: { findMany: vi.fn() },
    journalEntry: { findMany: vi.fn() },
    systemAccountRoleMove: { findMany: vi.fn(async () => []) },
    fixedAsset: { findMany: vi.fn(async () => []) },
  };
  return { ...tx, $transaction: vi.fn(async (fn: any) => fn(tx)), _tx: tx };
});
vi.mock('../../lib/prisma', () => ({ prisma: db }));
vi.mock('../../middleware/auth', () => ({ requireCap: () => (_q: any, _r: any, n: any) => n() }));
const run = vi.hoisted(() => ({ runRecurringTemplate: vi.fn(), runOccurrence: vi.fn(), runDueTemplates: vi.fn(), lastPostedDueDay: vi.fn(), cancelledDueDays: vi.fn() }));
vi.mock('../../services/recurringExecute', () => run);
const catchUp = vi.hoisted(() => ({ previewCatchUp: vi.fn(), catchUpTemplate: vi.fn() }));
vi.mock('../../services/recurringCatchUp', () => catchUp);

import router from '../recurring';
import { BusinessError } from '../../utils/errors';

let server: http.Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.user = { userId: 'u-1' }; next(); });
  app.use('/api/recurring', router);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const call = async (method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

const acc = (id: string) => ({ id, accountNumber: '6.1', name: 'Beban', rootType: 'EXPENSE', isGroup: false, isActive: true });
const journal = (debit: number, credit: number, extra: Record<string, unknown> = {}) => ({
  narration: 'Sewa bulanan',
  items: [{ accountId: A, debit, credit: 0, ...extra }, { accountId: B, debit: 0, credit }],
});
const createBody = (templateData: unknown, extra: Record<string, unknown> = {}) => ({
  name: 'Sewa', templateType: 'journal', frequency: 'monthly', nextRunDate: '2099-01-31', templateData, ...extra,
});

const stored = (over: Record<string, unknown> = {}) => ({
  id: TMPL, templateType: 'journal', frequency: 'monthly', dayOfMonth: 31, isActive: true, lastRunDate: null, endDate: null,
  nextRunDate: new Date('2020-01-31T00:00:00.000Z'), templateData: journal(100, 100), ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  db._tx.systemAccountMapping.findMany.mockResolvedValue([{ role: 'AR', accountId: CTRL }]);
  db._tx.inventoryItem.findMany.mockResolvedValue([]);
  db._tx.journalEntry.findMany.mockResolvedValue([]);
  db._tx.account.findMany.mockImplementation(async ({ where }: any) => where.id.in.map(acc));
  db._tx.recurringTemplate.create.mockImplementation(async ({ data }: any) => ({ id: TMPL, ...data }));
  db._tx.recurringTemplate.update.mockImplementation(async ({ data }: any) => ({ id: TMPL, ...data }));
  db._tx.recurringTemplate.findUnique.mockResolvedValue(stored());
  run.lastPostedDueDay.mockResolvedValue(null);
});

describe('GET /api/recurring', () => {
  it('names the past due days whose journal was cancelled', async () => {
    db._tx.recurringTemplate.findMany.mockResolvedValue([stored(), stored({ id: 'tmpl-2' })]);
    run.cancelledDueDays.mockResolvedValue(new Map([[TMPL, ['2019-12-31']]]));
    const { data } = (await call('GET', '/api/recurring')).body;
    expect(data.map((t: any) => t.cancelledDueDays)).toEqual([['2019-12-31'], []]);
  });
});

describe('GET /api/recurring/schedule-preview', () => {
  const preview = (query: Record<string, string>) => call('GET', `/api/recurring/schedule-preview?${new URLSearchParams(query)}`);

  it('new template: six due days, capped in short months; an empty day follows the next date', async () => {
    expect((await preview({ frequency: 'monthly', nextRunDate: '2099-01-31' })).body)
      .toEqual({ dueDays: ['2099-01-31', '2099-02-28', '2099-03-31', '2099-04-30', '2099-05-31', '2099-06-30'], ends: false });
    expect((await preview({ frequency: 'monthly', nextRunDate: '2099-02-25', dayOfMonth: '15' })).body.dueDays.slice(0, 2)).toEqual(['2099-02-25', '2099-03-15']);
    expect(db._tx.recurringTemplate.findUnique).not.toHaveBeenCalled();
  });

  it('stops at the end date', async () => {
    expect((await preview({ frequency: 'quarterly', nextRunDate: '2099-01-31', endDate: '2099-05-01' })).body)
      .toEqual({ dueDays: ['2099-01-31', '2099-04-30'], ends: true });
  });

  it('edited template: a yearly 29 February survives a preview in a common year', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ frequency: 'yearly', dayOfMonth: 29, nextRunDate: new Date('2095-02-28T00:00:00.000Z') }));
    const { body } = await preview({ templateId: TMPL, frequency: 'yearly', nextRunDate: '2095-02-28' });
    expect(body.dueDays.slice(0, 2)).toEqual(['2095-02-28', '2096-02-29']);
  });

  it('refuses a day that does not exist, an unknown frequency and an unknown template', async () => {
    expect(await preview({ frequency: 'monthly', nextRunDate: '2099-02-30' })).toMatchObject({ status: 400, body: { code: 'RECURRING_DATE_INVALID' } });
    expect((await preview({ frequency: 'hourly', nextRunDate: '2099-02-28' })).status).toBe(400);
    db._tx.recurringTemplate.findUnique.mockResolvedValue(null);
    expect((await preview({ templateId: 'x', frequency: 'monthly', nextRunDate: '2099-02-28' })).status).toBe(404);
  });
});

describe('POST /api/recurring', () => {
  it('stores a balanced template with normalized amounts', async () => {
    const r = await call('POST', '/api/recurring', createBody(journal(10000000, 10000000)));
    expect(r.status).toBe(201);
    expect(db._tx.recurringTemplate.create.mock.calls[0][0].data.templateData.items[0]).toEqual({ accountId: A, debit: '10000000.00', credit: '0.00' });
  });

  it('stores the due day as UTC midnight and the day of the next run as the anchor when none is sent', async () => {
    await call('POST', '/api/recurring', createBody(journal(5, 5)));
    await call('POST', '/api/recurring', createBody(journal(5, 5), { nextRunDate: '2099-02-28', dayOfMonth: 31 }));
    const data = db._tx.recurringTemplate.create.mock.calls.map((c: any) => c[0].data);
    expect(data[0]).toMatchObject({ nextRunDate: new Date('2099-01-31T00:00:00.000Z'), dayOfMonth: 31 });
    expect(data[1]).toMatchObject({ nextRunDate: new Date('2099-02-28T00:00:00.000Z'), dayOfMonth: 31 });
  });

  it('refuses Dr 10 jt / Cr 9 jt with JOURNAL_UNBALANCED', async () => {
    const r = await call('POST', '/api/recurring', createBody(journal(10000000, 9000000)));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('JOURNAL_UNBALANCED');
    expect(db._tx.recurringTemplate.create).not.toHaveBeenCalled();
  });

  it('refuses a control account with ACCOUNT_CONTROL', async () => {
    const data = { narration: 'x', items: [{ accountId: CTRL, debit: 5, credit: 0 }, { accountId: B, debit: 0, credit: 5 }] };
    const r = await call('POST', '/api/recurring', createBody(data));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('ACCOUNT_CONTROL');
  });

  it('refuses a partyId', async () => {
    const r = await call('POST', '/api/recurring', createBody(journal(5, 5, { partyId: '44444444-4444-4444-8444-444444444444' })));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('PARTY_NOT_ALLOWED');
  });

  it('refuses a past next run date', async () => {
    const r = await call('POST', '/api/recurring', createBody(journal(5, 5), { nextRunDate: '2020-01-01' }));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('RECURRING_DATE_PAST');
  });

  it('refuses a journal type with invoice data', async () => {
    const r = await call('POST', '/api/recurring', createBody({ items: [{ itemName: 'Beras', quantity: 1, rate: 10 }] }));
    expect(r.status).toBe(400);
    expect(db._tx.recurringTemplate.create).not.toHaveBeenCalled();
  });

  it('refuses fewer than two lines', async () => {
    const r = await call('POST', '/api/recurring', createBody({ narration: 'x', items: [{ accountId: A, debit: 5, credit: 0 }] }));
    expect(r.status).toBe(400);
  });
});

describe('PUT /api/recurring/:id', () => {
  it('clears the last error when the next due day moves, not when it is sent unchanged', async () => {
    await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2099-01-31' });
    await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2020-01-31' });
    const [moved, same] = db._tx.recurringTemplate.update.mock.calls.map((c: any) => c[0].data);
    expect(moved).toMatchObject({ lastError: null, lastErrorAt: null });
    expect(same).not.toHaveProperty('lastError');
  });

  it('lets a due template change its amounts without touching the date', async () => {
    const r = await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2020-01-31', templateData: journal(200, 200) });
    expect(r.status).toBe(200);
    expect(db._tx.recurringTemplate.update.mock.calls[0][0].data.templateData.items[0].debit).toBe('200.00');
  });

  it('accepts the unchanged date of a next run stored at 19:00Z and normalizes it to its business day', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ nextRunDate: new Date('2020-01-31T19:00:00.000Z') }));
    // the form sends the UTC day: 2020-01-31, while the WIB day is 2020-02-01
    const r = await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2020-01-31', templateData: journal(300, 300) });
    expect(r.status).toBe(200);
    expect(db._tx.recurringTemplate.update.mock.calls[0][0].data.nextRunDate).toEqual(new Date('2020-02-01T00:00:00.000Z'));
  });

  it('keeps the anchor day on an edit that sends no schedule, and takes the date when it is cleared', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ nextRunDate: new Date('2099-02-28T00:00:00.000Z') }));
    await call('PUT', `/api/recurring/${TMPL}`, { name: 'Sewa baru' });
    await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2099-03-15' });
    await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2099-03-15', dayOfMonth: null });
    const data = db._tx.recurringTemplate.update.mock.calls.map((c: any) => c[0].data);
    expect(data[0]).toEqual({ name: 'Sewa baru' });
    expect(data[1].dayOfMonth).toBe(31);
    expect(data[2].dayOfMonth).toBe(15);
  });

  it('refuses a stale date equal to the last posted due day', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ nextRunDate: new Date('2099-04-10T00:00:00.000Z') }));
    run.lastPostedDueDay.mockResolvedValue('2099-03-10');
    const r = await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2099-03-10' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('RECURRING_DATE_BEFORE_LAST_RUN');
  });

  it('refuses yesterday as a new date', async () => {
    const r = await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2020-01-30' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('RECURRING_DATE_PAST');
  });

  it('refuses a date before the last posted due day', async () => {
    run.lastPostedDueDay.mockResolvedValue('2099-03-10');
    const r = await call('PUT', `/api/recurring/${TMPL}`, { nextRunDate: '2099-03-01' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('RECURRING_DATE_BEFORE_LAST_RUN');
  });

  it('refuses switching to an invoice type while the stored data is a journal', async () => {
    const r = await call('PUT', `/api/recurring/${TMPL}`, { templateType: 'sales_invoice' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('RECURRING_TYPE_MISMATCH');
  });

  it('refuses journal-type update with unbalanced data', async () => {
    const r = await call('PUT', `/api/recurring/${TMPL}`, { templateData: journal(10, 9) });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('JOURNAL_UNBALANCED');
  });

  it('re-validates stored data before switching a template back on', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ isActive: false, templateData: journal(10, 9) }));
    const r = await call('PUT', `/api/recurring/${TMPL}`, { isActive: true });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('JOURNAL_UNBALANCED');
    expect(db._tx.recurringTemplate.update).not.toHaveBeenCalled();
  });

  it('switching a template back on after its due day has passed needs a new date', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ isActive: false }));
    for (const body of [{ isActive: true }, { isActive: true, nextRunDate: '2020-01-31' }]) {
      const r = await call('PUT', `/api/recurring/${TMPL}`, body);
      expect(r).toMatchObject({ status: 400, body: { code: 'RECURRING_DATE_PAST' } });
    }
    expect((await call('PUT', `/api/recurring/${TMPL}`, { isActive: true, nextRunDate: '2099-01-31' })).status).toBe(200);
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ isActive: false, nextRunDate: new Date('2099-01-31T00:00:00.000Z') }));
    expect((await call('PUT', `/api/recurring/${TMPL}`, { isActive: true })).status).toBe(200);
  });

  it('keeps, stores and clears the end date, and refuses one before the next due day', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ nextRunDate: new Date('2099-01-31T00:00:00.000Z') }));
    await call('PUT', `/api/recurring/${TMPL}`, { endDate: '2099-01-31' });
    await call('PUT', `/api/recurring/${TMPL}`, { endDate: null });
    const data = db._tx.recurringTemplate.update.mock.calls.map((c: any) => c[0].data);
    expect(data).toEqual([{ endDate: new Date('2099-01-31T00:00:00.000Z') }, { endDate: null }]);
    expect((await call('PUT', `/api/recurring/${TMPL}`, { endDate: '2099-01-30' })).body.code).toBe('RECURRING_END_BEFORE_NEXT');
    expect((await call('PUT', `/api/recurring/${TMPL}`, { endDate: '2099-02-30' })).body.code).toBe('RECURRING_DATE_INVALID');
    expect((await call('POST', '/api/recurring', createBody(journal(5, 5), { endDate: '2099-01-30' }))).body.code).toBe('RECURRING_END_BEFORE_NEXT');
  });

  it('deactivating does not re-validate', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(stored({ templateData: journal(10, 9) }));
    const r = await call('PUT', `/api/recurring/${TMPL}`, { isActive: false });
    expect(r.status).toBe(200);
  });

  it('returns 404 for an unknown template', async () => {
    db._tx.recurringTemplate.findUnique.mockResolvedValue(null);
    const r = await call('PUT', '/api/recurring/nope', { name: 'x' });
    expect(r.status).toBe(404);
  });
});

describe('POST /api/recurring/:id/execute', () => {
  it('runs the template as the caller and returns the posted journal', async () => {
    run.runRecurringTemplate.mockResolvedValue({ outcome: 'posted', journal: { id: 'je-1', entryNumber: 'JV-1' } });
    const r = await call('POST', `/api/recurring/${TMPL}/execute`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, result: { id: 'je-1', entryNumber: 'JV-1' } });
    expect(run.runRecurringTemplate).toHaveBeenCalledWith(TMPL, { userId: 'u-1' });
  });

  it('refuses a run that did not post with its code', async () => {
    const error = new BusinessError('Total debit (10) harus sama dengan total kredit (9).', 'JOURNAL_UNBALANCED');
    run.runRecurringTemplate.mockResolvedValue({ outcome: 'failed', code: 'JOURNAL_UNBALANCED', message: error.message, error });
    const r = await call('POST', `/api/recurring/${TMPL}/execute`);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'JOURNAL_UNBALANCED' });
  });

  it('refuses a template that is not due yet with RECURRING_NOT_DUE and its next due day', async () => {
    run.runRecurringTemplate.mockResolvedValue({ outcome: 'not_due', dueDay: '2099-02-28' });
    const r = await call('POST', `/api/recurring/${TMPL}/execute`);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'RECURRING_NOT_DUE', error: 'Template belum jatuh tempo; jatuh tempo berikutnya 2099-02-28.' });
  });

  it('answers 200 RECURRING_ALREADY_RAN with the journal when the due day is already posted', async () => {
    run.runRecurringTemplate.mockResolvedValue({ outcome: 'already_ran', journal: { id: 'je-1' }, dueDay: '2099-01-31' });
    const r = await call('POST', `/api/recurring/${TMPL}/execute`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: false, code: 'RECURRING_ALREADY_RAN', result: { id: 'je-1' } });
    expect(r.body.message).toContain('2099-01-31');
  });

  it('returns 404 for an unknown template', async () => {
    run.runRecurringTemplate.mockResolvedValue({ outcome: 'not_found' });
    const r = await call('POST', '/api/recurring/nope/execute');
    expect(r.status).toBe(404);
  });
});

describe('POST /api/recurring/:id/execute { occurrenceDate }', () => {
  it('posts the past due day asked for', async () => {
    run.runOccurrence.mockResolvedValue({ outcome: 'posted', journal: { id: 'je-2' } });
    const r = await call('POST', `/api/recurring/${TMPL}/execute`, { occurrenceDate: '2099-02-28' });
    expect(r.body).toEqual({ success: true, result: { id: 'je-2' } });
    expect(run.runOccurrence).toHaveBeenCalledWith(TMPL, '2099-02-28', { userId: 'u-1' });
    expect(run.runRecurringTemplate).not.toHaveBeenCalled();
  });

  it('refuses a doubtful due day with 409 and passes the confirmation on', async () => {
    const error = new BusinessError('x', 'RECURRING_OCCURRENCE_DOUBTFUL', 409);
    run.runOccurrence.mockResolvedValue({ outcome: 'failed', code: error.code, message: 'x', error, dueDay: '2099-02-28' });
    const r = await call('POST', `/api/recurring/${TMPL}/execute`, { occurrenceDate: '2099-02-28', confirmDoubtful: true });
    expect(r).toMatchObject({ status: 409, body: { code: 'RECURRING_OCCURRENCE_DOUBTFUL' } });
    expect(run.runOccurrence).toHaveBeenCalledWith(TMPL, '2099-02-28', { userId: 'u-1', confirmDoubtful: true });
  });
});

describe('POST /api/recurring/:id/catch-up', () => {
  const url = `/api/recurring/${TMPL}/catch-up`;

  it('previews with dryRun and needs until for the real run', async () => {
    catchUp.previewCatchUp.mockResolvedValue({ until: '2099-04-30', rows: [], total: 0, truncated: false });
    expect((await call('POST', url, { dryRun: true })).body).toMatchObject({ dryRun: true, until: '2099-04-30' });
    expect((await call('POST', url, {})).status).toBe(400);
    expect(catchUp.catchUpTemplate).not.toHaveBeenCalled();
  });

  it('reports the posted due days and the failure that stopped the rest', async () => {
    catchUp.catchUpTemplate.mockResolvedValue({
      posted: [{ dueDay: '2099-02-28', posting: { day: '2099-03-01', moved: true }, journal: { id: 'je-1', entryNumber: 'JV-1' } }],
      failed: { outcome: 'failed', dueDay: '2099-03-31', code: 'FISCAL_YEAR_MISSING', message: 'x', error: new Error('x') },
      remaining: 2,
    });
    const r = await call('POST', url, { until: '2099-04-30' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      success: false,
      posted: [{ dueDay: '2099-02-28', postingDay: '2099-03-01', moved: true, id: 'je-1', entryNumber: 'JV-1' }],
      failed: { dueDay: '2099-03-31', code: 'FISCAL_YEAR_MISSING', error: 'x' },
      remaining: 2,
    });
  });
});

describe('POST /api/recurring/run-due', () => {
  it('reports each due template with its outcome and code', async () => {
    run.runDueTemplates.mockResolvedValue([
      { templateId: 'a', name: 'Sewa', outcome: 'posted', posted: 3 },
      { templateId: 'b', name: 'Rusak', outcome: 'failed', posted: 0, code: 'LINE_AMOUNT_PRECISION', error: 'tiga desimal' },
    ]);
    const r = await call('POST', '/api/recurring/run-due');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      message: '1/2 template dijalankan.',
      results: [
        { templateId: 'a', name: 'Sewa', success: true, posted: 3 },
        { templateId: 'b', name: 'Rusak', success: false, posted: 0, error: 'tiga desimal', code: 'LINE_AMOUNT_PRECISION' },
      ],
    });
    expect(run.runDueTemplates).toHaveBeenCalledWith('u-1');
  });
});
