// @vitest-environment node
import { afterAll, describe, expect, it } from 'vitest';
import { renderToBuffer } from '@react-pdf/renderer';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import InvoicePDF from './InvoicePDF';
import { buildInvoicePdf } from '../../components/invoice-detail/buildInvoicePdf';
import { deriveInvoicePdfArgs } from '../../components/invoice-detail/deriveInvoicePdfArgs';
import SalesOrderPDF from './SalesOrderPDF';
import QuotationPDF from './QuotationPDF';
import DeliveryOrderPDF from './DeliveryOrderPDF';
import GoodsReceiptPDF from './GoodsReceiptPDF';
import WarehouseTransferPDF from './WarehouseTransferPDF';
import WarehouseStockPDF from './WarehouseStockPDF';
import StockOpnamePDF from './StockOpnamePDF';
import ProductionRunPDF from './ProductionRunPDF';
import { DailyReportPDF } from './DailyReportPDF';
import { runKgText, runLinesText } from './dailyProductionCells';
import { salesSummaryCells } from './dailySalesCells';
import { TrialBalancePDF, ProfitLossPDF, BalanceSheetPDF, CashFlowPDF, AgingPDF } from './ReportPDF';
import { agingPdfProps } from './agingPdfProps';
import { bsLabel, type BSSection } from './bsLabel';
import type { PlLine } from '../profitLossStatement';
import VehicleReportPDF from './VehicleReportPDF';
import InspectionDetailPDF from './InspectionDetailPDF';
import { PaymentRequestPDF, PaymentRequestSettlementPDF, type PaymentRequestPDFData, type PaymentRequestPDFProps } from './PaymentRequestPDF';
import { amountInWords } from './amountInWords';
import i18n from '@/i18n';
import { pdfDate, pdfMoneyAuto, pdfMonthShort, pdfNum, pdfRp, pdfRpAuto, pdfT } from './pdfFormat';

const bsEquity: BSSection[] = [{
  name: 'Modal', balance: 600, kind: 'account', children: [
    { name: 'Laba Ditahan', balance: 500, kind: 'retainedEarnings', children: [
      { name: 'Saldo Akun Laba Ditahan', balance: 500, kind: 'detail', detail: 'retainedAccount' },
    ] },
    { name: 'Laba Tahun Berjalan', balance: 100, kind: 'currentProfit' },
  ],
}];

/** Multi-step P/L: sections with an account tree (a group's direct posting too), an empty section, subtotals, a loss. */
const plStatement: PlLine[] = [
  { type: 'section', key: 'REVENUE', label: 'Pendapatan Usaha', effect: 'ADD', total: 1000, accounts: [
    { id: 'a41', name: 'Penjualan', accountNumber: '4.1', balance: 1000, children: [] },
  ] },
  { type: 'section', key: 'COGS', label: 'Harga Pokok Penjualan', effect: 'SUBTRACT', total: 800, accounts: [
    { id: 'g5', name: 'Beban Pokok Penjualan', accountNumber: '5', isGroup: true, balance: 800, children: [
      { id: 'a511', name: 'Selisih Harga', accountNumber: '5.11', balance: 50, children: [] },
      { id: 'g5:direct', name: 'Saldo Langsung Grup', accountNumber: '5', balance: 750, kind: 'detail', detail: 'groupDirect', accountId: 'g5', children: [] },
    ] },
  ] },
  { type: 'subtotal', key: 'GROSS_PROFIT', label: 'Laba Kotor', amount: 200 },
  { type: 'section', key: 'OPERATING_EXPENSE', label: 'Beban Usaha', effect: 'SUBTRACT', total: 300, accounts: [
    { id: 'a61', name: 'Beban Internet', accountNumber: '6.1', balance: 300, children: [] },
  ] },
  { type: 'subtotal', key: 'OPERATING_PROFIT', label: 'Laba Usaha', amount: -100 },
  { type: 'section', key: 'UNCLASSIFIED_EXPENSE', label: 'Beban Belum Diklasifikasi', effect: 'SUBTRACT', total: 0, accounts: [] },
  { type: 'subtotal', key: 'PROFIT_BEFORE_TAX', label: 'Laba Sebelum Pajak', amount: -100 },
  { type: 'subtotal', key: 'NET_PROFIT', label: 'Laba Bersih', amount: -100 },
];

const company = { name: 'PT Contoh Pangan', address: 'Bandar Lampung', phone: null, email: null, taxId: null, logoUrl: null };
const co = { ...company, invoiceSettings: null };
const day = '2026-10-04T00:00:00.000Z';

const emptyDaily = {
  sales: { invoices: [], summary: { count: 0, totalRevenue: 0, totalNewReceivables: 0, totalQty: 0 } },
  purchases: { invoices: [], summary: { count: 0, totalSpend: 0, totalNewPayables: 0, totalQty: 0 } },
  production: { runs: [], summary: { totalRuns: 0, totalInputKg: 0, totalOutputKg: 0, totalByProductKg: 0, avgYield: null, runsWithYield: 0 } },
  stock: { summary: { totalWarehouses: 0, totalItemLines: 0, totalNegative: 0, grandTotalValue: 0, unassignedValue: 0 }, warehouses: [], valuationNote: null },
  finance: { summary: { totalIn: 0, totalOut: 0, netCashFlow: 0, otherIn: 0, otherOut: 0, totalCash: 0 }, manualJournals: 0, cashBankBalances: [], paymentsIn: [], paymentsOut: [] },
  receivables: { summary: { totalOutstanding: 0, totalOverdue: 0, unaged: 0, totalCustomers: 0 }, byCustomer: [] },
  payables: { summary: { totalOutstanding: 0, totalOverdue: 0, unaged: 0, totalSuppliers: 0 }, bySupplier: [] },
  vendorDeposits: { summary: { totalDeposits: 0, totalApplied: 0, totalRefunded: 0, totalRemaining: 0 }, deposits: [] },
  customerDeposits: { summary: { totalDeposits: 0, totalApplied: 0, totalRefunded: 0, totalRemaining: 0 }, deposits: [] },
};

/** E2-R24: finance as of the report day from the ledger (negative balances, GL difference, deposits per party). */
const ledgerDaily = {
  ...emptyDaily,
  finance: {
    summary: { totalIn: 7_000_000, totalOut: 5_000_000, netCashFlow: 2_000_000, otherIn: 1_000_000, otherOut: -250_000, totalCash: 9_000_000 },
    manualJournals: 1,
    cashBankBalances: [{ accountId: 'a1', accountNumber: '1.1.2', accountName: 'Bank BRI', balance: 10_000_000 }, { accountId: 'a2', accountNumber: '1.1.1', accountName: 'Kas Kecil', balance: -1_000_000 }],
    paymentsIn: [{ paymentNumber: 'PAY-1', partyName: 'CV Maju', accountName: 'Bank BRI', amount: 6_000_000 }],
    paymentsOut: [{ paymentNumber: 'PAY-2', partyName: 'UD Tani', accountName: 'Bank BRI', amount: 5_250_000 }],
  },
  receivables: {
    summary: { totalOutstanding: 7_500_000, totalOverdue: 0, unaged: 400_000, totalCustomers: 2 },
    byCustomer: [
      { partyId: 'c1', customerName: 'CV Maju', current: 7_100_000, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, unaged: 0, total: 7_100_000 },
      { partyId: null, customerName: 'Tanpa pihak', current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, unaged: 400_000, total: 400_000 },
    ],
  },
  vendorDeposits: { summary: { totalDeposits: 25_000_000, totalApplied: 0, totalRefunded: 0, totalRemaining: 25_000_000 }, deposits: [{ partyId: 's1', supplierName: 'UD Tani', remaining: 25_000_000 }] },
  customerDeposits: { summary: { totalDeposits: 2_000_000, totalApplied: 0, totalRefunded: 0, totalRemaining: 2_000_000 }, deposits: [{ partyId: 'c1', customerName: 'CV Maju', remaining: 2_000_000 }] },
};

/** Default #6: a day whose returns (DPP) exceed its invoices' DPP; each invoice row shows its DPP. */
const returnDaily = {
  ...emptyDaily,
  sales: {
    summary: { count: 1, totalRevenue: -2_000_000, returnRevenue: 12_000_000, totalNewReceivables: 11_100_000, totalQty: 1 },
    invoices: [{ invoiceNumber: 'SI-1', customerName: 'CV Maju', items: [{ itemName: 'Beras' }], totalQty: 1, dpp: 10_000_000, grandTotal: 11_100_000, outstanding: 11_100_000 }],
  },
};

const ncrItems = [{ code: 'A-1', name: 'Gabah', qty: 1250.5, unit: 'Kg' }, { name: 'Karung', qty: 3, unit: 'Pcs', description: 'Putih' }];

const prBase: PaymentRequestPDFData = {
  number: 'PP-202610-0001', status: 'PAID', type: { name: 'Uang Muka Operasional', kind: 'CASH_ADVANCE' },
  requester: { fullName: 'Budi' }, supervisor: { fullName: 'Sari' }, department: 'Produksi',
  payeeKind: 'EMPLOYEE', payeeName: 'Budi', bankName: 'BRI', bankAccountNo: '1234', bankAccountHolder: 'Budi',
  purpose: 'Beli solar genset', neededBy: day, totalAmount: '2150000.00', createdAt: day, submittedAt: day,
  paymentDate: day, paymentReference: 'TRF-1', cashAccount: { accountNumber: '1.1.3', name: 'Bank Mandiri' },
  paidBy: { fullName: 'Kasir' }, journalEntry: { entryNumber: 'JV-202610-0001', status: 'Posted' },
  lines: [{ lineNo: 1, description: 'Solar 200 L', amount: 2150000, expenseDate: day, expenseAccount: { accountNumber: '6.1', name: 'BBM' } }],
  history: [
    { action: 'SUBMIT', fromStatus: 'DRAFT', toStatus: 'SUBMITTED', createdAt: day, actor: { fullName: 'Budi' } },
    { action: 'APPROVE', fromStatus: 'SUBMITTED', toStatus: 'PENDING_FINANCE', createdAt: day, actor: { fullName: 'Sari' } },
    { action: 'APPROVE', fromStatus: 'PENDING_FINANCE', toStatus: 'APPROVED', createdAt: day, actor: { fullName: 'Rina' } },
  ],
  attachments: [{ fileName: 'nota.pdf', scope: 'REQUEST' }],
  settlementStatus: 'SETTLED', settlementRealized: 2000000, settlementDate: day,
  settlementLines: [{ lineNo: 1, description: 'Solar 185 L', amount: 2000000, category: 'TRANSPORT' }],
};

/** Settled over two months; the December journal moved to the open period. */
const prTwoMonths: PaymentRequestPDFData = {
  ...prBase, settlementDate: '2027-01-10T00:00:00.000Z', settlementJournal: { entryNumber: 'JV-202701-0009', status: 'Posted' },
  journals: [
    { kind: 'SETTLEMENT', originDay: '2026-12-31T00:00:00.000Z', journalEntry: { entryNumber: 'JV-202701-0008', date: '2027-01-01T00:00:00.000Z', status: 'Posted' } },
    { kind: 'SETTLEMENT', originDay: '2027-01-10T00:00:00.000Z', journalEntry: { entryNumber: 'JV-202701-0009', date: '2027-01-10T00:00:00.000Z', status: 'Posted' } },
  ],
};

const cases: Array<[string, () => ReactElement]> = [
  ['InvoicePDF', () => (
    <InvoicePDF type="sales" invoiceNumber="SI-1" date={day} status="Submitted" grandTotal={1110000} party={{ name: 'CV Maju' }}
      items={[{ itemName: 'Beras', quantity: 100, unit: 'Kg', rate: 10000, amount: 1000000, taxPct: 11 }]} company={company}
      taxSummary={{ subtotal: 1000000, ppn: 110000, pph: 0, perLine: true }} />
  )],
  ['SalesOrderPDF', () => <SalesOrderPDF so={{ soNumber: 'PSN-1', date: day, status: 'Draft', customer: { name: 'CV Maju' }, items: [], grandTotal: 0 }} company={company} />],
  ['QuotationPDF', () => (
    <QuotationPDF company={co} quotation={{
      quotationNumber: 'QO-1', date: day, validUntil: day, status: 'Draft', customer: { name: 'CV Maju' }, subtotal: 1000, potongan: 0, biayaLain: 0, grandTotal: 1000,
      items: [{ itemName: 'Beras', quantity: 1, unit: 'Kg', rate: 1000, discount: 0, amount: 1000 }],
    }} />
  )],
  ['DeliveryOrderPDF', () => <DeliveryOrderPDF status="Submitted" doNumber="DO-1" date={day} customer={{ name: 'CV Maju' }} items={ncrItems} company={company} />],
  ['DeliveryOrderPDF (dari SO, dengan No. PO)', () => <DeliveryOrderPDF status="Submitted" doNumber="DO-2" date={day} poRef="PO-7702" soNumber="PSN-202609-0009" customer={{ name: 'CV Maju' }} items={ncrItems} company={company} />],
  ['DeliveryOrderPDF (SO tanpa No. PO)', () => <DeliveryOrderPDF status="Submitted" doNumber="DO-3" date={day} poRef="  " soNumber="PSN-202609-0010" customer={{ name: 'CV Maju' }} items={ncrItems} company={company} />],
  ['GoodsReceiptPDF', () => <GoodsReceiptPDF sttNumber="STT-1" date={day} supplier={{ name: 'CV Tani' }} items={ncrItems} company={company} />],
  ['WarehouseTransferPDF', () => <WarehouseTransferPDF transferNumber="TRF-1" date={day} fromWarehouseName="A" toWarehouseName="B" items={ncrItems} company={company} />],
  ['WarehouseStockPDF', () => (
    <WarehouseStockPDF generatedAt={new Date()} company={company} warehouses={[
      { code: 'G1', name: 'Gudang 1', location: null, isDefault: true, items: [{ code: 'A', name: 'Gabah', unit: 'Kg', category: null, currentStock: 10, averageCost: 5000 }] },
      { code: 'G2', name: 'Gudang 2', location: null, isDefault: false, items: [] },
    ]} />
  )],
  ['WarehouseStockPDF (nilai di luar gudang)', () => (
    <WarehouseStockPDF generatedAt={new Date()} company={company} asOfDate="2026-10-04" unassignedValue={-1250000} warehouses={[
      { code: 'G1', name: 'Gudang 1', location: null, isDefault: true, items: [{ code: 'A', name: 'Gabah', unit: 'Kg', category: null, currentStock: 10, averageCost: null, value: null }] },
    ]} />
  )],
  ['DailyReportPDF (nilai di luar gudang)', () => (
    <DailyReportPDF company={company} date={day} data={{ ...emptyDaily, stock: { ...emptyDaily.stock, summary: { ...emptyDaily.stock.summary, grandTotalValue: 5000000, unassignedValue: 5000000 } } }} />
  )],
  ['StockOpnamePDF', () => (
    <StockOpnamePDF opnameNumber="SO-1" date={day} status="Submitted" company={company}
      items={[{ code: 'A', name: 'Gabah', unit: 'Kg', systemStock: 10, actualStock: 8, difference: -2, unitCost: 5000, totalValue: -10000 }]} />
  )],
  ['StockOpnamePDF (revaluasi opname lama)', () => (
    <StockOpnamePDF opnameNumber="SO-2" date={day} status="Submitted" company={company} revaluation={-250000}
      items={[{ code: 'A', name: 'Gabah', unit: 'Kg', systemStock: 10, actualStock: 12, difference: 2, unitCost: 5000, totalValue: 10000 }]} />
  )],
  ['ProductionRunPDF', () => (
    <ProductionRunPDF runNumber="PR-1" date={day} company={company} inputs={[{ name: 'Gabah', qty: 100, unit: 'Kg', unitCost: 5000 }]}
      outputs={[{ name: 'Beras', qty: 60, unit: 'Kg', unitCost: 9000 }]} byproducts={[]} costs={[]}
      totals={{ totalMaterialCost: 500000, totalCostInputSide: 0, totalCostOutputSide: 0, totalByproductValue: 0, computedHpp: 8333.33, hppManualOverride: false, mainOutputQty: 60 }} />
  )],
  ['DailyReportPDF', () => <DailyReportPDF company={company} date={day} data={emptyDaily} />],
  ['DailyReportPDF (keuangan per tanggal dari jurnal)', () => <DailyReportPDF company={company} date={day} data={ledgerDaily} />],
  ['DailyReportPDF (retur hari ini melebihi penjualan, kolom DPP)', () => <DailyReportPDF company={company} date={day} data={returnDaily} />],
  ['DailyReportPDF (produksi dengan produk samping, yield tertimbang)', () => (
    <DailyReportPDF company={company} date={day} data={{ ...emptyDaily, production: {
      summary: { totalRuns: 2, totalInputKg: 10_000, totalOutputKg: 6_000, totalByProductKg: 3_000, avgYield: 60, runsWithYield: 1 },
      runs: [
        { runNumber: 'PR-1', yieldPct: 60, inputKg: 10_000, outputKg: 6_000, byProductKg: 3_000, inputs: [{ itemName: 'Gabah', quantity: 10_000, unit: 'Kg' }],
          outputs: [{ itemName: 'Beras', quantity: 6_000, unit: 'Kg', isByProduct: false }, { itemName: 'Sekam', quantity: 3_000, unit: 'Kg', isByProduct: true }] },
        { runNumber: 'PR-2', yieldPct: null, inputKg: 0, outputKg: 0, byProductKg: 0, inputs: [{ itemName: 'Karung', quantity: 10, unit: 'Pcs' }],
          outputs: [{ itemName: 'Pack', quantity: 10, unit: 'Pcs', isByProduct: false }] },
      ],
    } }} />
  )],
  ['TrialBalancePDF', () => (
    <TrialBalancePDF company={company} period="2026-03-01 s/d 2026-03-31" balanced
      rows={[
        { accountNumber: '1.1.1', accountName: 'Kas', openingDebit: 500, openingCredit: 0, debit: 100, credit: 90, closingDebit: 510, closingCredit: 0, isGroup: false, isActive: true },
        { accountNumber: '3.1', accountName: 'Modal', openingDebit: 0, openingCredit: 500, debit: 0, credit: 0, closingDebit: 0, closingCredit: 500 },
        { accountNumber: '4.1', accountName: 'Penjualan', openingDebit: 0, openingCredit: 0, debit: 0, credit: 100, closingDebit: 0, closingCredit: 100 },
        { accountNumber: '5', accountName: 'Beban Pokok', openingDebit: 0, openingCredit: 0, debit: 90, credit: 0, closingDebit: 90, closingCredit: 0, isGroup: true },
      ]}
      totals={{ openingDebit: 500, openingCredit: 500, debit: 190, credit: 190, closingDebit: 600, closingCredit: 600 }} />
  )],
  ['TrialBalancePDF (tidak seimbang, akun nonaktif)', () => (
    <TrialBalancePDF company={company} period="Okt 2026" balanced={false}
      rows={[{ accountNumber: '6.9', accountName: 'Beban Lama', openingDebit: 0, openingCredit: 0, debit: 10, credit: 0, closingDebit: 10, closingCredit: 0, isActive: false }]}
      totals={{ openingDebit: 0, openingCredit: 0, debit: 10, credit: 0, closingDebit: 10, closingCredit: 0 }} />
  )],
  ['ProfitLossPDF', () => <ProfitLossPDF company={company} period="Okt 2026" statement={[]} />],
  ['ProfitLossPDF (laba rugi bertingkat)', () => <ProfitLossPDF company={company} period="2026-01-01 s/d 2026-12-31" statement={plStatement} />],
  ['BalanceSheetPDF', () => (
    <BalanceSheetPDF company={company} asOf="2026-10-31" assets={[]} totalAssets={0} liabilities={[]} equity={[]} totalLiabilities={0} totalEquity={0} />
  )],
  ['BalanceSheetPDF (rincian ekuitas)', () => (
    <BalanceSheetPDF company={company} asOf="2026-03-31" assets={[{ name: 'Kas', balance: 600 }]} totalAssets={600} liabilities={[]} equity={bsEquity} totalLiabilities={0} totalEquity={600} />
  )],
  ['CashFlowPDF', () => (
    <CashFlowPDF company={company} period="2026-01-01 s/d 2026-10-31" operating={-500} investing={0} financing={1000} netChange={500}
      operatingItems={[{ description: 'Beban Listrik', amount: -500 }]} financingItems={[{ description: 'Setoran Modal', amount: 1000 }]} />
  )],
  ['CashFlowPDF (saldo kas awal/akhir dari GL)', () => (
    <CashFlowPDF company={company} period="2412-06-01 s/d 2412-06-30" operating={272.5} investing={100} financing={200} netChange={572.5}
      operatingItems={[{ description: 'Piutang Usaha', amount: 280 }, { description: 'Beban Komisi', amount: -2.5 }]}
      investingItems={[{ description: 'Mesin', amount: 120 }, { description: 'Akumulasi Penyusutan', amount: -40 }, { description: 'Laba Penjualan Aset', amount: 20 }]}
      financingItems={[{ description: 'Setoran Modal', amount: 200 }]} openingBalance={500} closingBalance={1072.5} />
  )],
  ['CashFlowPDF (selisih kas, jurnal tutup buku di akun kas)', () => (
    <CashFlowPDF company={company} period="2413-06-01 s/d 2413-06-30" operating={10} investing={0} financing={0} netChange={10}
      operatingItems={[{ description: 'Piutang Usaha', amount: 10 }]} openingBalance={100} closingBalance={123} difference={-13} />
  )],
  ['AgingPDF', () => <AgingPDF company={company} type="Customer" rows={[]} totals={{ current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, total: 0 } as never} />],
  ['AgingPDF (per tanggal, selisih GL)', () => {
    const { rows, totals, asOf, summary } = agingPdfProps(agingBody);
    return <AgingPDF company={company} type="Supplier" rows={rows} totals={totals} asOf={asOf} summary={summary} />;
  }],
  ['AgingPDF (selisih GL saling meniadakan)', () => {
    const { rows, totals, asOf, summary } = agingPdfProps(offsetBody);
    return <AgingPDF company={company} type="Customer" rows={rows} totals={totals} asOf={asOf} summary={summary} />;
  }],
  ['VehicleReportPDF', () => (
    <VehicleReportPDF company={{ name: 'PT Contoh', address: null }} generatedAt={new Date()} report={{
      period: { from: day, to: day, months: 1 },
      asset: { id: '1', code: 'V-1', name: 'Truk', categoryName: null, status: 'Active', condition: 'Baik', noPlat: 'BE 1 AB', brand: null, tipe: null, tahunProduksi: null, odometerTerakhir: null },
      tco: { breakdown: { service: 0, fuel: 0, tax: 0, insurance: 0, incident: 0 }, totalCost: 0, costPerMonth: 0, distanceKm: null, costPerKm: null, fuelCostPerKm: null, totalLiters: 0, kmPerLiter: null, counts: { service: 0, fuel: 0, tax: 0, insurance: 0, incident: 0 } },
      monthlyTrend: [], compliance: { taxes: [], insurances: [], openIncidents: [], issueCount: 0 },
      condition: { lastInspection: null, activeTires: [], activeTireCount: 0, lastOil: null },
    }} />
  )],
  ['InspectionDetailPDF', () => (
    <InspectionDetailPDF company={{ name: 'PT Contoh', address: null }} generatedAt={new Date()} printedBy="Admin" photos={[]} categories={[]}
      asset={{ code: 'V-1', name: 'Truk', noPlat: 'BE 1 AB' } as never} inspection={{ tanggal: day, overallResult: 'BAIK', odometer: 1000 } as never} />
  )],
  ['PaymentRequestPDF (dibayar, uang muka)', () => <PaymentRequestPDF pr={prBase} company={company} />],
  ['PaymentRequestPDF (draft vendor, perjalanan)', () => (
    <PaymentRequestPDF company={company} pr={{ ...prBase, status: 'DRAFT', payeeKind: 'VENDOR', type: { name: 'Dinas', kind: 'TRAVEL' }, paymentDate: null,
      travelDestination: 'Indramayu', travelStartDate: day, travelEndDate: day, travelParticipants: 'Budi, Sari', history: [], attachments: [] }} />
  )],
  ['PaymentRequestPDF (bayar Invoice Pembelian)', () => (
    <PaymentRequestPDF company={company} pr={{ ...prBase, payeeKind: 'VENDOR', type: { name: 'Pembayaran Supplier', kind: 'VENDOR_PAYMENT' }, lines: [],
      purchaseInvoice: { invoiceNumber: 'PI-202609-0003', date: day }, settlementStatus: null, settlementLines: [] }} />
  )],
  ['PaymentRequestSettlementPDF', () => <PaymentRequestSettlementPDF pr={prBase} company={company} />],
  ['PaymentRequestSettlementPDF (dua jurnal)', () => <PaymentRequestSettlementPDF pr={prTwoMonths} company={company} />],
  ['PaymentRequestSettlementPDF (kosong)', () => <PaymentRequestSettlementPDF pr={{ ...prBase, settlementStatus: 'OPEN', settlementLines: [], settlementRealized: null }} company={company} />],
];

const agingBody = {
  type: 'Supplier', asOf: '2026-12-31',
  parties: [
    { partyId: 'p1', name: 'CV Bumi', current: 100, d1to30: 200, d31to60: 0, d61to90: 0, over90: 50, opening: 0, adjustments: 10, difference: -5, total: 355 },
    { partyId: null, name: 'Tanpa pihak', current: 0, d1to30: 0, d31to60: 0, d61to90: 0, over90: 0, opening: 0, adjustments: 0, difference: 70, total: 70 },
  ],
  glTotal: 425,
  legacy: [],
};

// A booked adjustment of +200,000 offset by a GL difference of -200,000: the party nets to 0 unaged.
const offsetBody = {
  type: 'Customer', asOf: '2026-12-31',
  parties: [
    { partyId: 'p1', name: 'PT Sari', current: 500000, d1to30: 0, d31to60: 0, d61to90: 0, over90: 0, opening: 100000, adjustments: 200000, difference: -200000, total: 500000 },
  ],
  buckets: { current: 500000, d1to30: 0, d31to60: 0, d61to90: 0, over90: 0 },
  documents: 400000, opening: 100000, adjustments: 200000, difference: -200000, glTotal: 500000, total: 500000,
  legacy: [],
};

describe('agingPdfProps', () => {
  it('maps the per-party body: what has no age in its own column, rows add up to the GL', () => {
    const { rows, totals, asOf } = agingPdfProps(agingBody);
    expect(asOf).toBe('2026-12-31');
    expect(rows.map((r) => [r.name, r.unaged, r.total])).toEqual([['CV Bumi', 5, 355], ['Tanpa pihak', 70, 70]]);
    for (const r of rows) expect(r.current + r.d1_30 + r.d31_60 + r.d61_90 + r.d91_plus + (r.unaged ?? 0)).toBe(r.total);
    expect([totals.d1_30, totals.unaged, totals.total]).toEqual([200, 75, agingBody.glTotal]);
  });

  it('keeps a GL difference that the adjustments offset: party marked, summary split as the page footer', () => {
    const { rows, totals, summary } = agingPdfProps(offsetBody);
    expect(rows.map((r) => [r.name, r.unaged, r.review])).toEqual([['PT Sari', 0, true]]);
    expect(totals.total).toBe(offsetBody.glTotal);
    expect(summary).toEqual({ agedTotal: 500000, opening: 100000, adjustments: 200000, difference: -200000, glTotal: 500000, partiesWithDifference: 1 });
    expect(summary!.agedTotal + summary!.adjustments + summary!.difference).toBe(summary!.glTotal);
  });

  it('builds the summary from the parties for a body without totals', () => {
    const { rows, summary } = agingPdfProps(agingBody);
    expect(rows.map((r) => r.review)).toEqual([true, true]);
    expect(summary).toEqual({ agedTotal: 350, opening: 0, adjustments: 10, difference: 65, glTotal: 425, partiesWithDifference: 2 });
  });

  it('still maps the old per-name array', () => {
    const { rows, asOf, summary } = agingPdfProps([{ name: 'CV Bumi', current: 1, 1: 2, 31: 3, 61: 4, 91: 5, total: 15 }]);
    expect(asOf).toBeNull();
    expect(summary).toBeNull();
    expect(rows).toEqual([{ name: 'CV Bumi', current: 1, d1_30: 2, d31_60: 3, d61_90: 4, d91_plus: 5, unaged: 0, total: 15 }]);
  });
});

describe('amountInWords', () => {
  it('spells rupiah in Indonesian and English', () => {
    expect(amountInWords(2150000, 'id')).toBe('dua juta seratus lima puluh ribu rupiah');
    expect(amountInWords('1011.75', 'id')).toBe('seribu sebelas rupiah');
    expect(amountInWords(0, 'id')).toBe('nol rupiah');
    expect(amountInWords(1_000_000_000, 'id')).toBe('satu miliar rupiah');
    expect(amountInWords(2150000, 'en')).toBe('two million one hundred fifty thousand rupiah');
  });
});

describe('PDF templates render a valid document for a minimal fixture', () => {
  it.each(cases)('%s', async (_name, build) => {
    const buf = await renderToBuffer(build() as never);
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(buf.subarray(-8).toString()).toContain('%%EOF');
  }, 30000);
});

describe('PaymentRequestSettlementPDF journals', () => {
  const settlementPdf = PaymentRequestSettlementPDF as (p: PaymentRequestPDFProps) => ReactNode;
  /** The value of the "Jurnal" field in the box Finance fills in (the last one on the page). */
  const journalField = (pr: PaymentRequestPDFData): unknown => {
    const values: unknown[] = [];
    const visit = (node: ReactNode): void => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!isValidElement<{ label?: string; value?: unknown; children?: ReactNode }>(node)) return;
      if (node.props.label === pdfT()('paymentRequest.payment.journal')) values.push(node.props.value);
      visit(node.props.children);
    };
    visit(settlementPdf({ pr, company }));
    return values.at(-1);
  };

  it('prints every journal with its date and the day a moved one belongs to', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces('pdf');
    expect(journalField(prTwoMonths)).toBe('JV-202701-0008 · 01 Jan 2027 · tanggal asal 31 Des 2026\nJV-202701-0009 · 10 Jan 2027');
    expect(journalField({ ...prTwoMonths, journals: undefined })).toBe('JV-202701-0009 · 10 Jan 2027');
  });
});

describe('daily report sales summary cells', () => {
  it('keeps the sign of a negative revenue and shows the returns of the day', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces('pdf');
    const cells = salesSummaryCells(returnDaily.sales.summary, pdfT());
    const value = (label: string) => cells.find((c) => c.label === label)?.value;
    expect(value('Pendapatan (DPP)')).toBe(`(${pdfRp(2_000_000)})`);
    expect(value('Retur (DPP)')).toBe(pdfRp(12_000_000));
    expect(value('Piutang Baru')).toBe(pdfRp(11_100_000));
    expect(value('Pendapatan belum ditagih')).toBeUndefined();
    const accrued = salesSummaryCells({ ...returnDaily.sales.summary, accruedRevenue: -3_600_000 }, pdfT());
    expect(accrued.find((c) => c.label === 'Pendapatan belum ditagih')?.value).toBe(`(${pdfRp(3_600_000)})`);
  });
});

/** Every text of a PDF element tree in document order, function components expanded. */
function pdfTexts(node: ReactNode): string[] {
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(pdfTexts);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return typeof node.type === 'function'
    ? pdfTexts((node.type as (props: unknown) => ReactNode)(node.props))
    : pdfTexts(node.props.children);
}

describe('vehicle report', () => {
  const build = cases.find(([name]) => name === 'VehicleReportPDF')![1] as () => ReactElement<Parameters<typeof VehicleReportPDF>[0]>;
  const texts = (points: { checkedPoints: number; totalPoints: number | null }) => {
    const { props } = build();
    const lastInspection = { tanggal: day, overallResult: 'BAIK', odometer: 1000, notes: null, ...points };
    return pdfTexts(VehicleReportPDF({ ...props, report: { ...props.report, condition: { ...props.report.condition, lastInspection } } })).join('\n');
  };
  it('prints how many points were checked (14.70) and that no document is active (14.109)', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces('pdf');
    expect(texts({ checkedPoints: 5, totalPoints: 33 })).toMatch(/hasil Baik \(5\/33 diperiksa\) pada/);
    expect(texts({ checkedPoints: 5, totalPoints: null })).toContain('hasil Baik (5 titik diperiksa)');
    expect(texts({ checkedPoints: 33, totalPoints: 33 })).toMatch(/Belum ada dokumen aktif(\n|$)/);
  });
});

describe('sales order totals', () => {
  const so = { soNumber: 'PSN-1', date: day, status: 'Submitted', customer: { name: 'CV Maju' }, taxPct: 11, subtotal: 1_000_000, potongan: 0, biayaLain: 0 };
  const print = (over: object) => pdfTexts(<SalesOrderPDF so={{ ...so, ...over }} company={company} />);
  it('prints PPN and PPh of an order with PPh, and an order without PPh as before', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces('pdf');
    const item = { itemName: 'Jasa', quantity: 1, unit: 'rit', rate: 1_000_000, amount: 1_000_000, deliveredQty: 0 };
    const texts = print({ grandTotal: 1_090_000, items: [{ ...item, pphPct: '2' }] });
    expect(texts[texts.indexOf('PPh') + 1]).toBe(`-${pdfRp(20_000)}`);
    expect(texts[texts.indexOf('PPN') + 1]).toBe(pdfRp(110_000));
    expect(texts).toContain(pdfRp(1_090_000));
    expect(print({ grandTotal: 1_110_000, items: [{ ...item, pphPct: '0' }] })).not.toContain('PPh');
    const perLine = print({ taxPct: 0, grandTotal: 1_110_000, items: [{ ...item, pphPct: '0', taxPct: '11' }] });
    expect(perLine[perLine.indexOf('PPN') + 1]).toBe(pdfRp(110_000));
  });
});

describe('purchase invoice totals', () => {
  it('prints the amount before tax, PPN and PPh the server sends, not figures from the line amount (S14 #7)', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces('pdf');
    const t = pdfT();
    // PI-202611-0006: 4,800,000 + PPN 11% - PPh 2%; the line amount already holds both taxes.
    const invoice = {
      invoiceNumber: 'PI-202611-0006', date: day, status: 'Submitted', taxPct: 0, grandTotal: 5_232_000, outstanding: 5_232_000, supplier: { name: 'CV Tani' },
      items: [{ itemName: 'Jasa', quantity: 1, unit: 'pcs', rate: 4_800_000, amount: 5_232_000, taxPct: 11, pphPct: 2 }],
      taxSummary: { subtotal: 4_800_000, ppn: 528_000, pph: 96_000, perLine: true },
    };
    const texts = pdfTexts(buildInvoicePdf({ ...deriveInvoicePdfArgs('purchase', invoice), company: company as never }));
    const valueOf = (label: string) => texts.slice(texts.indexOf(label) + 1).slice(0, 3).join('');
    expect(valueOf(t('common.subtotal'))).toContain(pdfRp(4_800_000));
    expect(valueOf(t('invoice.vatPerItem'))).toContain(pdfRp(528_000));
    expect(valueOf(t('invoice.whtPerItem'))).toContain(pdfRp(96_000));
    expect(texts).toContain(pdfRp(5_232_000));
  });
});

describe('payment status of an invoice (UI audit finding 6)', () => {
  const invoicePdf = (props: object) => pdfTexts(
    <InvoicePDF type="sales" invoiceNumber="SI-1" date={day} status="Paid" grandTotal={14_760_225} outstanding={0} party={{ name: 'CV Maju' }}
      items={[{ itemName: 'Beras', quantity: 1, unit: 'Kg', rate: 14_760_225, amount: 14_760_225 }]} company={company}
      taxSummary={{ subtotal: 14_760_225, ppn: 0, pph: 0, perLine: true }} {...props} />,
  );

  it('names the return next to the money received', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces('pdf');
    const texts = invoicePdf({ paidFromCash: 4_000_000, paidFromDeposit: 5_000_000, paidFromReturns: 5_760_225, returnNumbers: ['RN-1', 'RN-2'] });
    const valueOf = (label: string) => texts[texts.indexOf(label) + 1];
    expect(valueOf('Bayar Tunai/Bank')).toBe(pdfRp(4_000_000));
    expect(valueOf('Retur RN-1, RN-2')).toBe(pdfRp(5_760_225));
  });

  it('prints no PPN column at a Non PKP company, unless the Invoice has PPN', () => {
    const t = pdfT();
    const column = t('invoice.columns.vat');
    const nonPkp = { ...company, vat: { taxStatus: 'NON_PKP' } };
    expect(invoicePdf({})).toContain(column);
    expect(invoicePdf({ company: nonPkp })).not.toContain(column);
    expect(invoicePdf({ company: nonPkp, taxSummary: { subtotal: 1, ppn: 1, pph: 0, perLine: true } })).toContain(column);
  });

  it('says nothing about payment on a cancelled invoice', () => {
    const t = pdfT();
    const texts = invoicePdf({ status: 'Cancelled' });
    expect(texts).not.toContain(t('invoice.paymentStatus'));
    expect(texts).not.toContain(t('invoice.paidInFull'));
  });
});

describe('daily report amounts below zero', () => {
  it('daily report: the largest balances, the others in one row, and where the full list is (finding 72)', () => {
    const t = pdfT();
    const party = (n: number) => ({ partyId: `c${n}`, customerName: `Customer ${n}`, supplierName: `Supplier ${n}`, current: n * 1000, d1_30: 0, d31_60: 0, d61_90: 0, d91_plus: 0, unaged: 0, total: n * 1000, remaining: n * 1000 });
    const parties = Array.from({ length: 300 }, (_, i) => party(i + 1));
    const texts = pdfTexts(<DailyReportPDF company={company} date={day} data={{
      ...emptyDaily,
      receivables: { ...emptyDaily.receivables, byCustomer: parties },
      payables: { ...emptyDaily.payables, bySupplier: parties },
      vendorDeposits: { ...emptyDaily.vendorDeposits, deposits: parties },
    }} />);
    expect(texts.filter((x) => /^Customer \d+$/.test(x))).toHaveLength(20);
    expect(texts.filter((x) => /^Supplier \d+$/.test(x))).toHaveLength(40);
    expect(texts).toContain('Customer 300');
    expect(texts).not.toContain('Customer 280');
    const others = texts.indexOf(t('daily.others', { count: 280 }));
    // 1 + 2 + ... + 280 thousand, in the aging column and in the total.
    expect(texts[others + 1]).toBe(pdfRp(39_340_000));
    expect(texts).toContain(t('daily.receivables.fullList'));
    expect(texts).toContain(t('daily.payables.fullList'));
  });

  it('keeps the sign the page shows: net cash flow, GL receivable and payable, stock values', async () => {
    await i18n.changeLanguage('id');
    await i18n.loadNamespaces('pdf');
    const t = pdfT();
    const texts = pdfTexts(<DailyReportPDF company={company} date={day} data={{
      ...emptyDaily,
      finance: { ...emptyDaily.finance, summary: { totalIn: 10_000_000, totalOut: 50_000_000, netCashFlow: -40_000_000, otherIn: 0, otherOut: 0, totalCash: 0 } },
      receivables: { ...emptyDaily.receivables, summary: { ...emptyDaily.receivables.summary, totalOutstanding: -3_000_000 } },
      payables: { ...emptyDaily.payables, summary: { ...emptyDaily.payables.summary, totalOutstanding: -4_000_000 } },
      stock: {
        ...emptyDaily.stock,
        summary: { ...emptyDaily.stock.summary, grandTotalValue: -7_000_000, unassignedValue: -5_000_000 },
        warehouses: [{ code: 'G1', name: 'Gudang 1', isDefault: true, itemCount: 1, totalValue: -2_000_000, items: [{ code: 'A', name: 'Gabah', unit: 'Kg', qty: -4, averageCost: 500_000, value: -2_000_000 }] }],
      },
    }} />);
    const valueOf = (label: string) => texts[texts.indexOf(label) + 1];
    const negative = (n: number) => `(${pdfRp(n)})`;
    expect(valueOf(t('daily.finance.cashIn'))).toBe(pdfRp(10_000_000));
    expect(valueOf(t('daily.finance.cashOut'))).toBe(pdfRp(50_000_000));
    expect(valueOf(t('daily.finance.netCashFlow'))).toBe(negative(40_000_000));
    expect(valueOf(t('daily.receivables.total'))).toBe(negative(3_000_000));
    expect(valueOf(t('daily.payables.total'))).toBe(negative(4_000_000));
    expect(valueOf(t('daily.stock.totalValue'))).toBe(negative(7_000_000));
    expect(valueOf(t('daily.stock.unassignedValue'))).toBe(negative(5_000_000));
    expect(texts.filter((x) => x === negative(2_000_000))).toHaveLength(2);
  });
});

describe('daily report production cells', () => {
  it('keeps each line quantity and unit, and shows a dash instead of 0 kg', () => {
    // Packing run: 10 Pcs karung -> 10 Pcs pack, no kg on either side.
    expect(runLinesText([{ itemName: 'Karung', quantity: 10, unit: 'Pcs' }])).toBe('Karung (10 Pcs)');
    expect(runKgText(0)).toBe('—');
    expect(runKgText(undefined)).toBe('—');
    // 6.000 kg rice + 50 karung + sekam by-product: the karung stays visible next to the kg column.
    expect(runLinesText([
      { itemName: 'Beras', quantity: 6000, unit: 'Kg', isByProduct: false },
      { itemName: 'Karung', quantity: 50, unit: 'Pcs', isByProduct: false },
      { itemName: 'Sekam', quantity: 2.5, unit: 'Ton', isByProduct: true },
    ])).toBe('Beras (6.000 Kg), Karung (50 Pcs), Sekam (2,5 Ton) *');
    expect(runKgText(6000)).toBe('6.000 kg');
  });
});

describe('pdfFormat', () => {
  it('formats Indonesian numbers, rupiah and dates through lib/format', () => {
    expect(pdfNum(1250.5, 3)).toBe('1.250,5');
    expect(pdfRp(1250000)).toContain('1.250.000');
    expect(pdfMoneyAuto(5500)).toBe('5.500');
    expect(pdfMoneyAuto(5500.5)).toBe('5.500,50');
    expect(pdfRpAuto(10)).toContain('10');
    expect(pdfDate('2026-10-04')).toBe('4 Oktober 2026');
    expect(pdfDate(null)).toBe('—');
  });
});

describe('ProductionRunPDF pages (95)', () => {
  const line = (code: string, name: string, qty: number, unitCost: number) => ({ code, name, qty, unit: 'Kg', unitCost });
  const build = (inputs: number) => (
    <ProductionRunPDF
      runNumber="PR-202612-0007" date={day} yieldPct={40} processes={['Pengeringan', 'Penggilingan', 'Penyosohan', 'Pengemasan']} notes="Giling gabah GKP menjadi beras" createdByName="Administrator"
      company={{ name: 'PT Contoh Pangan Nusantara', address: 'Jl. Raya Industri No. 88, Kawasan Pergudangan Blok D, Karawang', phone: '0267', taxId: '01.234' }}
      warehouseName="Gudang Pabrik"
      inputs={Array.from({ length: inputs }, () => line('DEMO-GKP', 'Gabah Kering Panen (GKP)', 6000, 6796.15))}
      outputs={[line('DEMO-BRS-PRM', 'Beras Premium', 2400, 11680.37)]}
      byproducts={[line('DEMO-BRS-MED', 'Beras Medium', 1320, 10200), line('DEMO-DDK', 'Dedak', 600, 2500)]}
      costs={['Upah giling', 'Listrik mesin'].map((description) => ({ description, costSide: 'InputSide' as const, basis: 'InputQty' as const, rate: 250, qtyBasis: 6000, totalAmount: 1500000 }))}
      totals={{ totalMaterialCost: 40776877, totalCostInputSide: 2220000, totalCostOutputSide: 0, totalByproductValue: 14964000, computedHpp: 11680.37, hppManualOverride: false, mainOutputQty: 2400 }}
    />
  );
  const pages = async (inputs: number) => ((await renderToBuffer(build(inputs) as never)).toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

  it('a run with by-products and costs fits on one page, signatures included', async () => {
    expect(await pages(1)).toBe(1);
  }, 30000);
});

describe('PDF texts and the built-in fonts (95)', () => {
  // Helvetica in a PDF only has the WinAnsi characters: anything else, such as the real minus sign, prints as a blank.
  const winAnsi = /^[\x20-\x7e\xa0-\xff\n\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]*$/;
  const texts = (node: unknown, path = ''): [string, string][] =>
    typeof node === 'string' ? [[path, node]] : Object.entries(node as object).flatMap(([k, v]) => texts(v, `${path}.${k}`));

  it.each(['id', 'en'])('has no character the font lacks (%s)', (language) => {
    expect(texts(i18n.getResourceBundle(language, 'pdf')).filter(([, text]) => !winAnsi.test(text))).toEqual([]);
  });
});

describe('PDF language follows the printing user', () => {
  afterAll(async () => {
    await i18n.changeLanguage('id');
  });

  it('translates template strings at generation time', async () => {
    await i18n.changeLanguage('id');
    expect(pdfT()('invoice.titleSales')).toBe('INVOICE PENJUALAN');
    expect(pdfT()('common.pageOf', { page: 1, total: 3 })).toBe('Halaman 1 dari 3');
    expect(pdfMonthShort('2026-10')).toBe('Okt 26');

    await i18n.changeLanguage('en');
    expect(pdfT()('invoice.titleSales')).toBe('SALES INVOICE');
    expect(pdfT()('common.pageOf', { page: 1, total: 3 })).toBe('Page 1 of 3');
    expect(pdfT()('common.itemCount', { count: 2 })).toBe('2 items');
    expect(pdfMonthShort('2026-10')).toBe('Oct 26');
  });

  it('labels synthetic balance-sheet rows from their kind, accounts by name', async () => {
    await i18n.changeLanguage('id');
    expect(bsLabel({ name: 'x', balance: 0, kind: 'currentProfit' })).toBe('Laba Tahun Berjalan');
    await i18n.changeLanguage('en');
    expect(bsLabel({ name: 'x', balance: 0, kind: 'retainedEarnings' })).toBe('Retained Earnings');
    expect(bsLabel({ name: 'x', balance: 0, kind: 'detail', detail: 'unclosedProfit' })).toBe('Prior-year profit not yet closed');
    expect(bsLabel({ name: 'Kas Besar', balance: 0, kind: 'account' })).toBe('Kas Besar');
    expect(bsLabel({ name: 'Laba Ditahan', balance: 0 })).toBe('Laba Ditahan');
  });

  it.each(cases)('%s renders in English', async (_name, build) => {
    await i18n.changeLanguage('en');
    const buf = await renderToBuffer(build() as never);
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  }, 30000);
});
