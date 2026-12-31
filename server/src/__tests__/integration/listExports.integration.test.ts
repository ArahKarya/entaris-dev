/**
 * Excel exports the server builds from its own query (UI audit finding 73): every matching row in the
 * order of the list, however many pages it takes, and what each column holds.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import ExcelJS from 'exceljs';
import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import paymentsRouter from '../../routes/payments';
import salesRouter from '../../routes/sales';
import purchaseRouter from '../../routes/purchase';
import quotationsRouter from '../../routes/quotations';
import partiesRouter from '../../routes/parties';
import itemsRouter from '../../routes/inventory/items';
import auditRouter from '../../routes/audit';
import reportsRouter from '../../routes/reports';
import fixedAssetsRouter from '../../routes/fixedAssets';
import projectGuaranteesRouter from '../../routes/projectGuarantees';
import { auditLogExport, cashLedgerExport, fixedAssetExport, purchaseInvoiceExport, salesInvoiceExport } from '../../services/exports/listExports';
import { guaranteeExport } from '../../services/exports/guaranteeExport';
import { ledgerBookExport } from '../../services/exports/ledgerBookExport';
import { offsetPages, type ExcelExport, type Row } from '../../services/exports/excelFile';
import { cashLedgerPage } from '../../services/paymentList';
import { systemAccounts } from '../../services/systemAccounts';
import { ledgerLines } from '../../services/ledger/ledgerQueries';
import { startOfBusinessDay } from '../../utils/businessDate';
import { createPaymentFlowWorld, pay, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld } from '../helpers/paymentFlowFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
type Tx = Prisma.TransactionClient;
const Y = 2413;

let prisma: PrismaClient;
let pool: Pool;
let server: http.Server;
let base: string;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  const app = express();
  app.use('/payments', paymentsRouter).use('/sales/invoices', salesRouter).use('/purchase/invoices', purchaseRouter).use('/quotations', quotationsRouter)
    .use('/parties', partiesRouter).use('/items', itemsRouter).use('/audit', auditRouter).use('/reports', reportsRouter)
    .use('/fixed-assets', fixedAssetsRouter).use('/project-guarantees', projectGuaranteesRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      systemAccounts.invalidateCache();
      await fn(tx, await createPaymentFlowWorld(tx, Y));
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    systemAccounts.invalidateCache();
  }
}

async function records(tx: Tx, spec: ExcelExport): Promise<Record<string, Row[number]>[]> {
  const rows: Row[] = [];
  for await (const page of spec.rows(tx)) rows.push(...page);
  return rows.map((row) => {
    expect(row).toHaveLength(spec.headers.length);
    return Object.fromEntries(spec.headers.map((h, i) => [h, row[i]]));
  });
}

d('list exports', () => {
  it('invoices: paid is what was paid, not a return or a cancellation (finding 6)', async () => {
    await inRollback(async (tx, w) => {
      const si = await salesInvoice(tx, w, { day: `${Y}-03-05`, amount: 1_000 });
      await receive(tx, w, { day: `${Y}-03-06`, amount: 400 });
      const cancelled = await salesInvoice(tx, w, { day: `${Y}-03-07`, amount: 700, partyId: w.customerB.id });
      await tx.salesInvoice.update({ where: { id: cancelled.id }, data: { status: 'Cancelled', outstanding: 0 } });
      const where = { partyId: { in: [w.customerA.id, w.customerB.id] } };
      const sales = await records(tx, salesInvoiceExport(where, [{ date: 'asc' }, { id: 'asc' }], 'id'));
      expect(sales).toMatchObject([
        { Tanggal: `05 Mar ${Y}`, 'Nomor Dokumen': si.invoiceNumber, 'Nama Produk': 'IT-PY jasa', Qty: 1, 'Total Invoice': 1_000, 'Sudah Dibayar': 400, 'Sisa Tagihan': 600, Status: 'Dibayar Sebagian' },
        { 'Total Invoice': 700, 'Sudah Dibayar': 0, 'Sisa Tagihan': 0 },
      ]);

      const purchase = await purchaseInvoice(tx, w, { day: `${Y}-03-05`, amount: 900 });
      await pay(tx, w, { day: `${Y}-03-06`, amount: 900 });
      const bought = await records(tx, purchaseInvoiceExport({ partyId: w.supplierA.id }, [{ date: 'asc' }, { id: 'asc' }], 'en'));
      expect(Object.values(bought[0])).toEqual(expect.arrayContaining([900, 'Paid', 'IT-PY jasa', w.supplierA.name]));
      // Input VAT of a line: how it is treated and what of it is credited; empty on a line from before.
      expect(bought[0]).toMatchObject({ 'VAT treatment': '', 'Credited VAT': 0 });
      await tx.purchaseInvoiceItem.updateMany({
        where: { purchaseInvoiceId: purchase.id }, data: { taxPct: 11, vatTreatment: 'SHARED', vatSharePct: 40, vatAmount: 89.19, vatCredited: 35.68 },
      });
      const [shared] = await records(tx, purchaseInvoiceExport({ partyId: w.supplierA.id }, [{ date: 'asc' }], 'id'));
      expect(shared).toMatchObject({ 'PPN (%)': 11, 'Perlakuan PPN': 'Dipakai bersama (40%)', 'PPN dikreditkan': 35.68 });
    });
  }, 120_000);

  it('cash ledger: the same rows in small pages as in one, each amount in its own column', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: `${Y}-03-01`, amount: 1_000 });
      for (let i = 1; i <= 7; i += 1) await receive(tx, w, { day: `${Y}-03-05`, amount: i });
      const filter = { partyId: w.customerA.id } as never;
      const sort = { field: 'date', dir: 'desc' } as const;
      const whole = await cashLedgerPage(tx, filter, sort, { skip: 0, take: 100 });
      const paged: string[] = [];
      for await (const page of offsetPages((skip, take) => cashLedgerPage(tx, filter, sort, { skip, take }), 2)) paged.push(...page.map((r) => r.id));
      expect(paged).toEqual(whole.map((r) => r.id));
      const rows = await records(tx, cashLedgerExport(filter, sort, 'id'));
      expect(rows.map((r) => Number(r.Masuk)).sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(rows.every((r) => r.Keluar === '' && r.Pihak === w.customerA.name && r.Arah === 'Masuk')).toBe(true);
    });
  }, 120_000);

  it('ledger book: per account opening, lines with running balance, total; searched like the page', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: `${Y}-02-01`, amount: 1_000 });
      await receive(tx, w, { day: `${Y}-02-02`, amount: 300 });
      await receive(tx, w, { day: `${Y}-03-02`, amount: 200 });
      const cash = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
      const range = { start: `${Y}-03-01`, end: `${Y}-03-31` };
      const expected = await ledgerLines(tx, cash, range, { limit: 100 });
      const rows = (await records(tx, ledgerBookExport(range, cash.accountNumber, 'id'))).filter((r) => Object.values(r)[0] === cash.accountNumber);
      const balance = (r: Record<string, Row[number]>) => Object.values(r).at(-1);
      expect(rows).toHaveLength(expected.lines.length + 2);
      expect([balance(rows[0]), balance(rows[1]), balance(rows[2])]).toEqual([
        expected.opening.toNumber(), expected.lines[0].balance.toNumber(), expected.closing.toNumber(),
      ]);
      expect(Object.values(rows[1])[2]).toBe(`02/03/${Y}`);
      // Finding 48: every line names its journal; the opening and total rows have none.
      expect(rows.map((r) => r['No. Jurnal'])).toEqual(['', ...expected.lines.map((l) => l.entryNumber), '']);
      expect(expected.lines[0].entryNumber).toBeTruthy();
    });
  }, 120_000);

  it('audit trail: the names of the screen and the document number (45)', async () => {
    await inRollback(async (tx) => {
      const user = await tx.user.findFirstOrThrow({ select: { id: true } });
      const log = await tx.auditLog.create({
        data: { userId: user.id, action: 'APPROVE', entityType: 'purchase-orders', entityId: `it-${Y}`, newValues: { poNumber: 'PO-IT-1' } },
      });
      const where = { id: log.id };
      expect(await records(tx, auditLogExport(where, [{ createdAt: 'desc' }], 'id'))).toMatchObject([
        { Aksi: 'Setujui', 'Kode Aksi': 'APPROVE', Entitas: 'Purchase Order', 'Nomor dokumen': 'PO-IT-1', 'ID Entitas': `it-${Y}`, 'Nilai Lama': '—' },
      ]);
      expect(await records(tx, auditLogExport(where, [{ createdAt: 'desc' }], 'en'))).toMatchObject([{ Entity: 'Purchase orders', 'Document number': 'PO-IT-1' }]);
    });
  }, 120_000);

  it('project guarantees: the list of today, and the figures and the account of an earlier day', async () => {
    await inRollback(async (tx, w) => {
      const account = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
      const g = await tx.projectGuarantee.create({
        data: {
          guaranteeNumber: `UJ-IT-${Y}`, date: startOfBusinessDay(`${Y}-02-01`), partyId: w.customerA.id, guaranteeType: 'Pelaksanaan', projectName: 'Proyek IT',
          amount: 1_000, status: 'Selesai', guaranteeAccountId: account.id, accountId: account.id, fiscalYearId: w.fyId, createdBy: w.userId,
          settlements: { create: { date: startOfBusinessDay(`${Y}-04-01`), returnAmount: 900, forfeitAmount: 100, returnAccountId: account.id, createdBy: w.userId } },
        },
      });
      const [today] = await records(tx, guaranteeExport({ search: g.guaranteeNumber }, 'id'));
      expect(today).toMatchObject({
        Nomor: g.guaranteeNumber, 'Tanggal setor': `01 Feb ${Y}`, 'Pemberi proyek': w.customerA.name, Jenis: 'Pelaksanaan',
        'Jumlah disetor': 1_000, Dikembalikan: 900, Hangus: 100, Sisa: 0, Status: 'Selesai',
      });
      expect(today).not.toHaveProperty('Akun pemegang saldo');
      const [then] = await records(tx, guaranteeExport({ search: g.guaranteeNumber, asOf: `${Y}-03-31` }, 'en'));
      expect(then).toMatchObject({ Returned: 0, Outstanding: 1_000, Status: 'Deposited', Type: 'Performance', 'In the General Ledger': 'Yes' });
      expect(then['Account holding the balance']).toBe(`${account.accountNumber} · ${account.name}`);
      expect(await records(tx, guaranteeExport({ search: g.guaranteeNumber, status: 'Selesai', asOf: `${Y}-03-31` }, 'id'))).toEqual([]);
    });
  }, 120_000);

  it('fixed assets: the columns of the register file, numbers as numbers', async () => {
    await inRollback(async (tx, w) => {
      const { id, accountNumber, name } = await tx.account.findUniqueOrThrow({ where: { id: w.accounts.cash.id } });
      const asset = (n: number) => tx.fixedAsset.create({
        data: {
          assetNumber: `FA-IT-${Y}-${n}`, name: `Tanah ${n}`, category: 'Tanah IT', acquisitionDate: new Date(`${Y}-02-15T00:00:00.000Z`), acquisitionCost: 1_000.5,
          usefulLifeMonths: 0, salvageValue: 0, bookValue: 1_000.5, depreciationMethod: 'none', assetAccountId: id, fiscalYearId: w.fyId, createdBy: w.userId,
        },
      });
      await asset(2);
      await tx.fixedAsset.updateMany({
        where: { category: 'Tanah IT' },
        data: { purchasePrice: 1_000.5, vatPct: 11, vatAmount: 110, vatTreatment: 'CREDITABLE', vatCredited: 110, depreciationStart: 'PURCHASE_MONTH' },
      });
      await asset(1);
      const rows = await records(tx, fixedAssetExport({ category: 'Tanah IT' }, [{ assetNumber: 'asc' }]));
      expect(rows.map((r) => r.asset_number)).toEqual([`FA-IT-${Y}-1`, `FA-IT-${Y}-2`]);
      expect(rows[1]).toMatchObject({
        depreciation_start: 'PURCHASE_MONTH', purchase_price: 1_000.5, vat_pct: 11, vat_amount: 110, vat_treatment: 'CREDITABLE', vat_credited: 110,
      });
      expect(rows[0]).toMatchObject({ depreciation_start: 'NEXT_MONTH', purchase_price: '', vat_pct: '', vat_amount: 0, vat_treatment: '', vat_credited: 0 });
      expect(rows[0]).toMatchObject({
        name: 'Tanah 1', acquisition_date: `${Y}-02-15`, acquisition_cost: 1_000.5, book_value: 1_000.5, status: 'Active',
        asset_account: `${accountNumber} ${name}`, depreciation_account: '', accumulated_dep_account: '',
      });
    });
  }, 120_000);

  it('the routes answer an Excel file with headers in the language of the user', async () => {
    const paths = [
      '/payments/ledger/export', '/sales/invoices/export', '/purchase/invoices/export', '/quotations/export', '/parties/export', '/items/export',
      '/audit/export', '/reports/ledger-book/export', '/reports/receivable-schedule/export', '/reports/payable-schedule/export',
      '/fixed-assets/export', '/project-guarantees/export', '/project-guarantees/export?asOf=2413-03-31',
    ];
    for (const path of paths) {
      const r = await fetch(`${base}${path}`, { headers: { 'X-Entaris-Lang': 'en' } });
      expect(r.status, path).toBe(200);
      expect(r.headers.get('content-type'), path).toContain('spreadsheetml');
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(await r.arrayBuffer());
      expect(wb.worksheets[0].getRow(1).cellCount, path).toBeGreaterThan(5);
      if (path.startsWith('/payments')) expect(wb.worksheets[0].getRow(1).values).toContain('Date');
    }
  }, 120_000);

  it('a filter the list refuses is refused here too', async () => {
    const r = await fetch(`${base}/payments/ledger/export?startDate=x`);
    expect(r.status).toBe(400);
    expect(await r.json()).toHaveProperty('error');
    for (const path of ['/fixed-assets/export?status=x', '/project-guarantees/export?due=x', '/project-guarantees/export?asOf=x', '/project-guarantees/export?asOf=2413-03-31&status=x']) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(400);
    }
  });
});
