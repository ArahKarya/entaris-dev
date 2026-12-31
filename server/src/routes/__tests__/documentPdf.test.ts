/**
 * PDF dokumen untuk agen: POST /attachments/pdf-link (tiket) + resolveDocumentPdf (render nyata dengan bundel client).
 * Loopback GET detail dimock; bundel SSR nyata dipakai bila sudah dibangun (npm run build:pdf di client).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import { existsSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

vi.hoisted(() => {
  process.env.JWT_SECRET = 'unit-test-jwt-secret-value-0123456789';
});

const { prismaMock, permission } = vi.hoisted(() => ({
  prismaMock: { user: { findUnique: vi.fn() }, transactionAttachment: { findUnique: vi.fn() } },
  permission: { can: vi.fn() },
}));
vi.mock('../../lib/prisma', () => ({ prisma: prismaMock }));
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../services/permissionService', async () => {
  const real = await vi.importActual<typeof import('../../services/permissionService')>('../../services/permissionService');
  return { ...real, can: permission.can };
});

import { resetUsedJtiForTests, verifyFileTicket, fileTicketSecret } from '../../services/fileTicket';
import { pdfBundlePath, resolveDocumentPdf, isPdfKind, PDF_DOCS, reportParamsOf, RETURN_WITHOUT_NOTE } from '../../services/documentPdf';
import { translateMessage } from '../../i18n/translateMessage';
import attachmentLinks from '../attachmentLinks';

let server: Server;
let base = '';

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret';
  process.env.PUBLIC_BASE_URL = 'https://erp.contoh.id';
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { user?: { userId: string; role: string } }).user = { userId: 'u1', role: 'Accountant' };
    next();
  });
  app.use('/attachments', attachmentLinks);
  await new Promise<void>((r) => {
    server = app.listen(0, () => r());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  vi.clearAllMocks();
  resetUsedJtiForTests();
  permission.can.mockResolvedValue(true);
});

const post = (body: unknown) =>
  fetch(`${base}/attachments/pdf-link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('POST /attachments/pdf-link', () => {
  it('mengembalikan tiket document-pdf berisi jenis:id', async () => {
    const r = await post({ docType: 'quotation', docId: 'abc-123' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ mimeType: 'application/pdf', oneTimeUse: true, expiresInSeconds: 300, docType: 'quotation' });
    const ticket = String(j.url).split('/api/files/dl/')[1];
    expect(verifyFileTicket(fileTicketSecret(), ticket)).toMatchObject({ uid: 'u1', kind: 'document-pdf', ref: 'quotation:abc-123' });
    expect(permission.can).toHaveBeenCalledWith('Accountant', 'quotation', 'view');
  });

  it('403 bila tak punya izin view modul dokumen', async () => {
    permission.can.mockResolvedValue(false);
    expect((await post({ docType: 'purchase_order', docId: 'x' })).status).toBe(403);
  });

  it('400 untuk docType tak dikenal / input kosong', async () => {
    expect((await post({ docType: 'rahasia', docId: 'x' })).status).toBe(400);
    expect((await post({ docType: 'quotation' })).status).toBe(400);
  });
});

describe('resolveDocumentPdf', () => {
  it('isPdfKind hanya menerima jenis terdaftar', () => {
    expect(isPdfKind('proforma_invoice')).toBe(true);
    expect(isPdfKind('constructor')).toBe(false);
    expect(isPdfKind(undefined)).toBe(false);
  });

  it('ref rusak → 404', async () => {
    expect(await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'tanpa-pemisah')).toMatchObject({ ok: false, status: 404 });
    expect(await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'invoice_x:1')).toMatchObject({ ok: false, status: 404 });
  });

  it('retur Surat Jalan yang belum ditagih tidak punya nota PDF', async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => (typeof url === 'string' && url.startsWith('http://127.0.0.1:')
      ? new Response(JSON.stringify({ returnNumber: 'RN-T-2', salesInvoiceId: null, deliveryOrderId: 'do-1', totalReturn: 0, items: [] }), { status: 200 })
      : realFetch(url as never, init))));
    const result = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'sales_return:id-2');
    vi.unstubAllGlobals();
    expect(result).toEqual({ ok: false, status: 400, error: RETURN_WITHOUT_NOTE });
    expect(translateMessage(RETURN_WITHOUT_NOTE, 'en')).not.toBe(RETURN_WITHOUT_NOTE);
  });

  const hasBundle = existsSync(pdfBundlePath());
  const hasBundle2 = hasBundle;
  (hasBundle ? it : it.skip)('merender PDF nyata dari bundel client untuk 5 jenis dokumen penjualan/pembelian', async () => {
    const item = { itemName: 'Pellet Sekam', quantity: 10, unit: 'Ton', rate: 1500000, discount: 0, taxPct: 11, amount: 15000000, estimatedRate: 1500000, estimatedAmount: 15000000 };
    const base = { date: '2026-10-22', validUntil: '2026-11-22', status: 'Submitted', subtotal: 15000000, potongan: 0, biayaLain: 0, grandTotal: 16650000, totalEstimated: 15000000, customer: { name: 'CV Pembeli' }, supplier: { name: 'PT Pemasok' }, items: [item] };
    const bodies: Record<string, unknown> = {
      quotation: { ...base, quotationNumber: 'QUO-T-1' },
      proforma_invoice: { ...base, proformaNumber: 'PRO-T-1', displayStatus: 'Terkirim', payment: { paid: 1000 } },
      sales_order: { ...base, soNumber: 'SO-T-1' },
      purchase_order: { ...base, poNumber: 'PO-T-1', displayStatus: 'Submitted' },
      sales_return: { ...base, returnNumber: 'RN-T-1', taxAmount: 1650000, pphAmount: 0, totalReturn: 16650000, arReducedAmount: 16650000, creditCreatedAmount: 0, salesInvoice: { id: 'i1', invoiceNumber: 'INV-T-1' } },
    };
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (typeof url !== 'string' || !url.startsWith('http://127.0.0.1:')) return realFetch(url as never, init);
      calls.push(url);
      if (url.includes('/api/settings/company')) return new Response(JSON.stringify({ companyName: 'PT Contoh Pangan' }), { status: 200 });
      const kind = Object.keys(bodies).find((k) => url.includes({ quotation: '/quotations/', proforma_invoice: '/proforma-invoices/', sales_order: '/sales-orders/', purchase_order: '/purchase-orders/', sales_return: '/sales-returns/' }[k]!));
      return new Response(JSON.stringify(bodies[kind!]), { status: 200 });
    }));
    for (const [kind, name] of [['quotation', 'QUO-T-1'], ['proforma_invoice', 'PRO-T-1'], ['sales_order', 'SO-T-1'], ['purchase_order', 'PO-T-1'], ['sales_return', 'RN-T-1']]) {
      const r = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, `${kind}:id-1`);
      expect(r.ok, `${kind}`).toBe(true);
      if (r.ok) {
        expect(r.fileName).toBe(`${name}.pdf`);
        expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
        expect(r.buffer.length).toBeGreaterThan(2000);
      }
    }
    vi.unstubAllGlobals();
    expect(calls.some((c) => c.includes('/api/quotations/id-1'))).toBe(true);
  }, 60_000);

  (hasBundle2 ? it : it.skip)('merender PDF nyata untuk DO, STT, Transfer, Opname, Produksi', async () => {
    const wh = { code: 'GD1', name: 'Gudang Utama' };
    const inv = { code: 'BRG-1' };
    const line = { inventoryItem: inv, itemName: 'Pellet Sekam', quantity: 10, unit: 'Ton', description: 'curah' };
    const common = { date: '2026-10-22', status: 'Submitted', nomorMobil: 'B 1234 XY', driverName: 'Budi', recipientName: 'Sari', notes: 'tes' };
    const bodies: Record<string, unknown> = {
      delivery_order: { ...common, doNumber: 'DO-T-1', customer: { name: 'CV Bumi', address: 'Jl. A', phone: '0812' }, salesOrder: { soNumber: 'SO-1', customerRefNo: 'PO-C' }, items: [line] },
      goods_receipt: { ...common, sttNumber: 'STT-T-1', supplier: { name: 'Pemasok X' }, purchaseOrder: { poNumber: 'PO-1' }, items: [line] },
      stock_transfer: { ...common, transferNumber: 'TRF-T-1', fromWarehouse: wh, toWarehouse: { code: 'GD2', name: 'Gudang Dua' }, items: [{ quantity: 5, item: { code: 'BRG-1', name: 'Pellet', unit: 'Ton' } }] },
      stock_opname: { ...common, opnameNumber: 'OPN-T-1', createdBy: { fullName: 'Admin' }, items: [
        { item: { code: 'BRG-1', name: 'Pellet', unit: 'Ton' }, systemStock: 10, actualStock: 8, difference: -2, unitCost: 1000, totalValue: -2000 },
        { item: { code: 'BRG-2', name: 'Abu', unit: 'Kg' }, systemStock: 5, actualStock: 5, difference: 0, unitCost: 10, totalValue: 0 },
      ] },
      production_run: { runNumber: 'PRD-T-1', date: '2026-10-22', notes: 'tes', yieldPct: 65, computedHpp: 8000, totalMaterialCost: 50000, totalCostInputSide: 1000, totalCostOutputSide: 0, totalByproductValue: 0, runProcesses: [{ process: { name: 'Giling' } }], runCosts: [{ description: 'Listrik', costSide: 'InputSide', basis: 'InputQty', rate: 100, qtyBasis: 10, totalAmount: 1000 }],
        items: [
          { lineType: 'Input', quantity: 10, unitPrice: 5000, warehouse: wh, item: { code: 'GBH', name: 'Gabah', unit: 'Ton' } },
          { lineType: 'Output', quantity: 6, warehouse: wh, item: { code: 'BRS', name: 'Beras', unit: 'Ton', averageCost: 8000 } },
        ] },
    };
    const urlKey: Record<string, string> = { delivery_order: '/delivery-orders/', goods_receipt: '/goods-receipts/', stock_transfer: '/stock-transfers/', stock_opname: '/stock-opname/', production_run: '/inventory/production-runs/' };
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (typeof url !== 'string' || !url.startsWith('http://127.0.0.1:')) return realFetch(url as never, init);
      if (url.includes('/api/settings/company')) return new Response(JSON.stringify({ companyName: 'PT Contoh Pangan' }), { status: 200 });
      const kind = Object.keys(urlKey).find((k) => url.includes(urlKey[k]));
      return new Response(JSON.stringify(bodies[kind!]), { status: 200 });
    }));
    const names: Record<string, string> = { delivery_order: 'DO-T-1.pdf', goods_receipt: 'STT-T-1.pdf', stock_transfer: 'TRF-T-1.pdf', stock_opname: 'stok-opname-OPN-T-1.pdf', production_run: 'PRD-T-1.pdf' };
    for (const kind of Object.keys(names)) {
      const r = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, `${kind}:id-1`);
      expect(r.ok, kind).toBe(true);
      if (r.ok) {
        expect(r.fileName).toBe(names[kind]);
        expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
        expect(r.buffer.length, kind).toBeGreaterThan(1500);
        if (process.env.PDF_DUMP_DIR) writeFileSync(`${process.env.PDF_DUMP_DIR}/${names[kind]}`, r.buffer);
      }
    }
    vi.unstubAllGlobals();
  }, 90_000);

  (hasBundle2 ? it : it.skip)('merender PDF nyata invoice penjualan & pembelian (rincian pembayaran, deposit)', async () => {
    const it1 = { itemName: 'Pellet Sekam', quantity: 10, unit: 'Ton', rate: 1500000, discount: 0, taxPct: 11, pphPct: 0, amount: 15000000, description: 'curah' };
    const base = {
      date: '2026-10-20', dueDate: '2026-11-20', terms: 'NET 30', status: 'PartiallyPaid', grandTotal: 16650000, outstanding: 6650000,
      taxPct: 11, potongan: 0, biayaLain: 0, items: [it1],
      taxSummary: { subtotal: 15000000, ppn: 1650000, pph: 0, perLine: true },
      paymentAllocations: [{ allocatedAmount: 7000000, payment: { paymentNumber: 'PAY-T-1', status: 'Posted', date: '2026-10-21', amount: 7000000, referenceNo: 'TRF-9', notes: null, account: { accountNumber: '1.1.3', name: 'Bank Mandiri', rootType: 'ASSET' }, splits: [] } }],
      depositApplications: [{ appliedAmount: 3000000, isCancelled: false, appliedAt: '2026-10-22', depositPayment: { paymentNumber: 'DEP-1', date: '2026-10-15' } }],
    };
    const bodies: Record<string, unknown> = {
      sales_invoice: { ...base, invoiceNumber: 'SI-T-1', customer: { name: 'CV Bumi Pangan', address: 'Jl. A', customerDepositBalance: 500000 } },
      purchase_invoice: { ...base, invoiceNumber: 'PI-T-1', supplier: { name: 'Pemasok X', depositBalance: 0 } },
    };
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (typeof url !== 'string' || !url.startsWith('http://127.0.0.1:')) return realFetch(url as never, init);
      if (url.includes('/api/settings/company')) return new Response(JSON.stringify({ companyName: 'PT Contoh Pangan', invoiceSettings: null }), { status: 200 });
      return new Response(JSON.stringify(url.includes('/sales/invoices/') ? bodies.sales_invoice : bodies.purchase_invoice), { status: 200 });
    }));
    for (const [kind, name] of [['sales_invoice', 'SI-T-1'], ['purchase_invoice', 'PI-T-1']]) {
      const r = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, `${kind}:id-1`);
      expect(r.ok, kind).toBe(true);
      if (r.ok) {
        expect(r.fileName).toBe(`${name}.pdf`);
        expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
        expect(r.buffer.length, kind).toBeGreaterThan(2000);
        if (process.env.PDF_DUMP_DIR) writeFileSync(`${process.env.PDF_DUMP_DIR}/${name}.pdf`, r.buffer);
      }
    }
    vi.unstubAllGlobals();
  }, 90_000);

  (hasBundle2 ? it : it.skip)('merender PDF nyata Pengajuan Pembayaran & Pertanggungjawaban (payload GET /payment-requests/:id)', async () => {
    const day = '2026-10-20T00:00:00.000Z';
    const body = {
      id: 'pr-1', number: 'PP-202610-0007', status: 'PAID', type: { name: 'Uang Muka Operasional', kind: 'CASH_ADVANCE' },
      requester: { fullName: 'Budi Santoso' }, supervisor: { fullName: 'Sari' }, department: 'Produksi',
      payeeKind: 'EMPLOYEE', payeeName: 'Budi Santoso', bankName: 'BRI', bankAccountNo: '0123456789', bankAccountHolder: 'Budi Santoso',
      purpose: 'Pembelian solar genset dan oli mesin giling', neededBy: day, totalAmount: '2150000.00', createdAt: day, submittedAt: day,
      paymentDate: day, paymentReference: 'TRF-88', cashAccount: { accountNumber: '1.1.3', name: 'Bank Mandiri' }, paidBy: { fullName: 'Rina' },
      journalEntry: { entryNumber: 'JV-202610-0101', status: 'Posted' },
      lines: [
        { lineNo: 1, description: 'Solar 200 L', amount: '1800000.00', expenseDate: day, expenseAccount: null },
        { lineNo: 2, description: 'Oli mesin 10 L', amount: '350000.00', expenseDate: day, expenseAccount: null },
      ],
      history: [
        { action: 'SUBMIT', fromStatus: 'DRAFT', toStatus: 'SUBMITTED', createdAt: day, actor: { fullName: 'Budi Santoso' } },
        { action: 'APPROVE', fromStatus: 'SUBMITTED', toStatus: 'PENDING_FINANCE', createdAt: day, actor: { fullName: 'Sari' } },
        { action: 'APPROVE', fromStatus: 'PENDING_FINANCE', toStatus: 'APPROVED', createdAt: day, actor: { fullName: 'Rina' } },
        { action: 'SETTLE_SUBMIT', fromStatus: 'OPEN', toStatus: 'SUBMITTED', createdAt: day, actor: { fullName: 'Budi Santoso' } },
        { action: 'SETTLE_APPROVE', fromStatus: 'SUBMITTED', toStatus: 'PENDING_FINANCE', createdAt: day, actor: { fullName: 'Sari' } },
        { action: 'SETTLE_POST', fromStatus: 'PENDING_FINANCE', toStatus: 'SETTLED', createdAt: day, actor: { fullName: 'Rina' } },
      ],
      attachments: [{ id: 'a1', fileName: 'nota-solar.jpg', mimeType: 'image/jpeg', scope: 'REQUEST' }, { id: 'a2', fileName: 'kwitansi.pdf', mimeType: 'application/pdf', scope: 'SETTLEMENT' }],
      settlementStatus: 'SETTLED', settlementRealized: '2000000.00', settlementDate: day, settlementReference: 'SETOR-1',
      settlementCashAccount: { accountNumber: '1.1.3', name: 'Bank Mandiri' }, settlementJournal: { entryNumber: 'JV-202610-0140', status: 'Posted' },
      settlementLines: [
        { lineNo: 1, description: 'Solar 185 L', amount: '1650000.00', expenseDate: day, expenseAccount: { accountNumber: '6.4.1', name: 'BBM Genset' } },
        { lineNo: 2, description: 'Oli mesin 10 L', amount: '350000.00', expenseDate: day, expenseAccount: { accountNumber: '6.4.2', name: 'Pemeliharaan Mesin' } },
      ],
    };
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (typeof url !== 'string' || !url.startsWith('http://127.0.0.1:')) return realFetch(url as never, init);
      calls.push(url);
      if (url.includes('/api/settings/company')) return new Response(JSON.stringify({ companyName: 'PT Contoh Pangan', address: 'Indramayu' }), { status: 200 });
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    for (const [kind, name] of [['payment_request', 'PP-202610-0007.pdf'], ['payment_request_settlement', 'PP-202610-0007_pertanggungjawaban.pdf']]) {
      const r = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, `${kind}:pr-1`);
      expect(r.ok, kind).toBe(true);
      if (r.ok) {
        expect(r.fileName).toBe(name);
        expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
        expect(r.buffer.length, kind).toBeGreaterThan(2000);
        if (process.env.PDF_DUMP_DIR) writeFileSync(`${process.env.PDF_DUMP_DIR}/${name}`, r.buffer);
      }
    }
    vi.unstubAllGlobals();
    expect(calls.filter((c) => c.includes('/api/payment-requests/pr-1')).length).toBe(2);
  }, 90_000);

  it('tiket pdf-link pengajuan memakai izin modul payment_request', async () => {
    for (const docType of ['payment_request', 'payment_request_settlement']) {
      const r = await post({ docType, docId: 'pr-1' });
      expect(r.status, docType).toBe(200);
      expect(permission.can).toHaveBeenLastCalledWith('Accountant', 'payment_request', 'view');
    }
  });

  it('meneruskan 403/404 dari endpoint detail (RBAC datang dari endpoint itu)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403 })));
    expect(await resolveDocumentPdf({ userId: 'u1', role: 'Viewer' }, 'quotation:q1')).toMatchObject({ ok: false, status: 403 });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    expect(await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'sales_order:nope')).toMatchObject({ ok: false, status: 404 });
    vi.unstubAllGlobals();
  });
});

describe('laporan (docId = parameter)', () => {
  it('path laporan valid dibangun; parameter ngawur → null', () => {
    const p = (k: keyof typeof PDF_DOCS, id: string) => PDF_DOCS[k].path(encodeURIComponent(id));
    expect(p('report_profit_loss', '2026-01-01..2026-03-31')).toBe('/api/reports/profit-loss?startDate=2026-01-01&endDate=2026-03-31');
    expect(p('report_balance_sheet', '2026-10-24')).toBe('/api/reports/balance-sheet?date=2026-10-24');
    expect(p('report_aging', 'Supplier')).toBe('/api/reports/aging?type=Supplier');
    expect(p('report_aging', 'Customer@2411-12-31')).toBe('/api/reports/aging?type=Customer&asOf=2411-12-31');
    expect(p('report_aging', 'Customer@2411-02-30')).toBeNull();
    expect(p('report_aging', 'Customer@2411-12-31@x')).toBeNull();
    expect(p('report_daily', '2026-10-24')).toBe('/api/reports/daily?date=2026-10-24');
    expect(p('report_profit_loss', '2026-03-31..2026-01-01')).toBeNull();
    expect(p('report_profit_loss', '2026-02-30..2026-03-01')).toBeNull();
    expect(p('report_trial_balance', '2026-01-01')).toBeNull();
    expect(p('report_cash_flow', '2026-01-01..2026-01-31&x=1')).toBeNull();
    expect(p('report_aging', 'customer')).toBeNull();
    expect(p('report_balance_sheet', '24-10-2026')).toBeNull();
  });

  it('reportParamsOf memetakan docId → parameter templat', () => {
    expect(reportParamsOf('report_cash_flow', '2026-01-01..2026-01-31')).toEqual({ startDate: '2026-01-01', endDate: '2026-01-31' });
    expect(reportParamsOf('report_daily', '2026-10-24')).toEqual({ date: '2026-10-24' });
    expect(reportParamsOf('report_aging', 'Supplier')).toEqual({ agingType: 'Supplier' });
    expect(reportParamsOf('report_aging', 'Supplier@2411-12-31')).toEqual({ agingType: 'Supplier', date: '2411-12-31' });
    expect(reportParamsOf('quotation', 'abc')).toEqual({});
  });

  it('tiket: izin modul reports; parameter salah → 400; nama berkas deskriptif', async () => {
    const ok = await post({ docType: 'report_profit_loss', docId: '2026-01-01..2026-03-31' });
    expect(ok.status).toBe(200);
    const j = await ok.json();
    const ticket = verifyFileTicket(fileTicketSecret(), String(j.url).split('/api/files/dl/')[1]);
    expect(ticket).toMatchObject({ kind: 'document-pdf', ref: 'report_profit_loss:2026-01-01..2026-03-31', fn: 'Laba-Rugi-2026-01-01-sd-2026-03-31.pdf' });
    expect(permission.can).toHaveBeenCalledWith('Accountant', 'reports', 'view');
    const bad = await post({ docType: 'report_profit_loss', docId: 'kemarin' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/YYYY-MM-DD/);
    permission.can.mockResolvedValue(false);
    expect((await post({ docType: 'report_balance_sheet', docId: '2026-10-24' })).status).toBe(403);
  });

  it('resolveDocumentPdf: parameter laporan rusak → 400 tanpa memanggil loopback', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect(await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'report_daily:bukan-tanggal')).toMatchObject({ ok: false, status: 400 });
    vi.unstubAllGlobals();
    expect(f).not.toHaveBeenCalled();
  });

  /** Current GET /reports/profit-loss shape: sections (one with a group's direct posting), subtotals, summary, meta. */
  const plAccount = (id: string, name: string, accountNumber: string, balance: number, extra: Record<string, unknown> = {}) => (
    { id, name, accountNumber, isGroup: false, balance, children: [], kind: 'account', accountId: id, selectable: true, ...extra });
  const PL_BODY = {
    revenue: [plAccount('a41', 'Penjualan', '4.1', 15000000)],
    expense: [plAccount('g5', 'Beban Pokok Penjualan', '5', 4000000, { isGroup: true, selectable: false })],
    totalRevenue: 15000000, totalExpense: 4000000, netProfit: 11000000,
    statement: [
      { type: 'section', key: 'REVENUE', label: 'Pendapatan Usaha', effect: 'ADD', total: 15000000, accounts: [plAccount('a41', 'Penjualan', '4.1', 15000000)] },
      { type: 'section', key: 'COGS', label: 'Harga Pokok Penjualan', effect: 'SUBTRACT', total: 4000000, accounts: [
        plAccount('g5', 'Beban Pokok Penjualan', '5', 4000000, { isGroup: true, selectable: false, children: [
          plAccount('a511', 'Selisih Harga Pembelian', '5.11', 1000000),
          plAccount('g5:direct', 'Saldo Langsung Grup', '5', 3000000, { kind: 'detail', detail: 'groupDirect', accountId: 'g5' }),
        ] }),
      ] },
      { type: 'subtotal', key: 'GROSS_PROFIT', label: 'Laba Kotor', amount: 11000000 },
      { type: 'section', key: 'OPERATING_EXPENSE', label: 'Beban Usaha', effect: 'SUBTRACT', total: 0, accounts: [] },
      { type: 'subtotal', key: 'OPERATING_PROFIT', label: 'Laba Usaha', amount: 11000000 },
      { type: 'subtotal', key: 'PROFIT_BEFORE_TAX', label: 'Laba Sebelum Pajak', amount: 11000000 },
      { type: 'section', key: 'INCOME_TAX', label: 'Beban Pajak Penghasilan', effect: 'SUBTRACT', total: 0, accounts: [] },
      { type: 'subtotal', key: 'NET_PROFIT', label: 'Laba Bersih', amount: 11000000 },
    ],
    summary: {
      revenue: 15000000, cogs: 4000000, grossProfit: 11000000, operatingExpense: 0, operatingProfit: 11000000, otherIncome: 0,
      otherExpense: 0, financeCost: 0, unclassified: 0, profitBeforeTax: 11000000, incomeTax: 0, netProfit: 11000000,
    },
    meta: { startDate: '2026-01-01', endDate: '2026-03-31', unclassified: [] },
  };

  const hasBundleR = existsSync(pdfBundlePath());
  (hasBundleR ? it : it.skip)('merender PDF nyata untuk 6 laporan', async () => {
    const bodies: Record<string, unknown> = {
      'profit-loss': PL_BODY,
      'balance-sheet': { assets: [{ name: 'Kas', balance: 9000000 }], liabilities: [{ name: 'Hutang Usaha', balance: 2000000 }], equity: [{ name: 'Modal', balance: 7000000 }], totalAssets: 9000000, totalLiabilities: 2000000, totalEquity: 7000000 },
      'trial-balance': {
        rows: [
          { accountNumber: '1.1', name: 'Kas', openingDebit: 5000000, openingCredit: 0, debit: 4000000, credit: 0, closingDebit: 9000000, closingCredit: 0 },
          { accountNumber: '3.1', name: 'Modal', openingDebit: 0, openingCredit: 5000000, debit: 0, credit: 4000000, closingDebit: 0, closingCredit: 9000000 },
        ],
        totals: { openingDebit: 5000000, openingCredit: 5000000, debit: 4000000, credit: 4000000, closingDebit: 9000000, closingCredit: 9000000 },
        balanced: true,
      },
      'cash-flow': { operating: 5000000, investing: -1000000, financing: 0, netChange: 4000000, details: { operating: [{ name: 'Penerimaan', amount: 5000000 }], investing: [], financing: [] } },
      aging: {
        type: 'Customer', asOf: '2026-03-31',
        parties: [{ partyId: 'p1', name: 'CV Bumi', current: 100, d1to30: 200, d31to60: 0, d61to90: 0, over90: 50, opening: 0, adjustments: 0, difference: 25, total: 375 }],
        buckets: { current: 100, d1to30: 200, d31to60: 0, d61to90: 0, over90: 50 }, adjustments: 0, difference: 25, glTotal: 375, total: 375,
        legacy: [{ name: 'CV Bumi', current: 100, 1: 200, 31: 0, 61: 0, 91: 50, total: 350 }],
      },
    };
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (typeof url !== 'string' || !url.startsWith('http://127.0.0.1:')) return realFetch(url as never, init);
      if (url.includes('/api/settings/company')) return new Response(JSON.stringify({ companyName: 'PT Contoh Pangan' }), { status: 200 });
      const key = Object.keys(bodies).find((k) => url.includes(`/api/reports/${k}`));
      if (key) return new Response(JSON.stringify(bodies[key]), { status: 200 });
      return new Response(JSON.stringify({ tidak: 'dipakai' }), { status: 404 });
    }));
    const cases: Array<[string, string, string]> = [
      ['report_profit_loss', '2026-01-01..2026-03-31', 'Laba-Rugi-2026-01-01-sd-2026-03-31.pdf'],
      ['report_balance_sheet', '2026-03-31', 'Neraca-2026-03-31.pdf'],
      ['report_trial_balance', '2026-01-01..2026-03-31', 'Neraca-Saldo-2026-01-01-sd-2026-03-31.pdf'],
      ['report_cash_flow', '2026-01-01..2026-03-31', 'Arus-Kas-2026-01-01-sd-2026-03-31.pdf'],
    ];
    const sizes: Record<string, number> = {};
    for (const [kind, spec, name] of cases) {
      const r = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, `${kind}:${spec}`);
      expect(r.ok, kind).toBe(true);
      if (r.ok) {
        expect(r.fileName).toBe(name);
        expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
        expect(r.buffer.length).toBeGreaterThan(2000);
        sizes[kind] = r.buffer.length;
        if (process.env.PDF_DUMP_DIR) writeFileSync(`${process.env.PDF_DUMP_DIR}/${name}`, r.buffer);
      }
    }
    // The statement rows are drawn: an empty statement (header and footer only) renders a smaller file.
    bodies['profit-loss'] = { ...PL_BODY, statement: [] };
    const plEmpty = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'report_profit_loss:2026-01-01..2026-03-31');
    expect(plEmpty.ok).toBe(true);
    if (plEmpty.ok) expect(sizes.report_profit_loss).toBeGreaterThan(plEmpty.buffer.length);
    const ag = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'report_aging:Customer');
    expect(ag.ok).toBe(true);
    if (ag.ok) {
      expect(ag.fileName).toMatch(/^Aging-Piutang-\d{4}-\d{2}-\d{2}\.pdf$/);
      if (process.env.PDF_DUMP_DIR) writeFileSync(`${process.env.PDF_DUMP_DIR}/aging.pdf`, ag.buffer);
    }
    const dated = await resolveDocumentPdf({ userId: 'u1', role: 'Admin' }, 'report_aging:Customer@2026-03-31');
    expect(dated.ok).toBe(true);
    vi.unstubAllGlobals();
  }, 90_000);
});
