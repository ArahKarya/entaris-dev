// Words in the title of an AIRA request (requestTitle.ts) for the values of a choice, and the English names of the
// fields a call can empty (the Indonesian ones are args.CLEARED_LABELS).

import type { Language } from '../utils/language';

type Words = Record<Language, string>;
const w = (id: string, en: string): Words => ({ id, en });

export const CHOICES: Readonly<Record<string, Words>> = {
  ya: w('ya', 'yes'), tidak: w('tidak', 'no'), true: w('ya', 'yes'), false: w('tidak', 'no'),
  Receive: w('penerimaan dari Customer', 'payment from a customer'), Pay: w('pembayaran ke Supplier', 'payment to a supplier'),
  VendorDeposit: w('uang muka ke Supplier', 'supplier deposit'), CustomerDeposit: w('uang muka dari Customer', 'customer deposit'),
  VendorRefund: w('refund dari Supplier', 'supplier refund'), CustomerRefund: w('refund ke Customer', 'customer refund'),
  In: w('masuk', 'in'), Out: w('keluar', 'out'), AdjustmentIn: w('penyesuaian masuk', 'adjustment in'), AdjustmentOut: w('penyesuaian keluar', 'adjustment out'),
  IN: w('masuk', 'in'), OUT: w('keluar', 'out'), TRANSFER: w('pindah lokasi', 'transfer'), ADJUSTMENT: w('penyesuaian', 'adjustment'),
  ASSET: w('Aset', 'Asset'), LIABILITY: w('Liabilitas', 'Liability'), EQUITY: w('Ekuitas', 'Equity'), REVENUE: w('Pendapatan', 'Revenue'), EXPENSE: w('Beban', 'Expense'),
  RETAINED_EARNINGS: w('Laba Ditahan', 'Retained Earnings'),
  NEW_JOURNAL: w('jurnal baru', 'new journal'), LINK_JOURNAL: w('jurnal yang sudah ada', 'existing journal'), LINK_PI: w('Invoice Pembelian', 'purchase invoice'), OPENING: w('saldo awal', 'opening balance'),
  SALE: w('dijual', 'sold'), SCRAP: w('dibuang', 'scrapped'), LOST: w('hilang', 'lost'),
  GOOD: w('baik', 'good'), FAIR: w('cukup', 'fair'), POOR: w('buruk', 'poor'), BROKEN: w('rusak', 'broken'),
  Baru: w('Baru', 'New'), Diproses: w('Diproses', 'In progress'), Dikonversi: w('Dikonversi', 'Converted'), Hilang: w('Hilang', 'Lost'), Ditutup: w('Ditutup', 'Closed'),
  Telepon: w('telepon', 'phone call'), WhatsApp: w('WhatsApp', 'WhatsApp'), Email: w('email', 'email'), WalkIn: w('datang langsung', 'walk-in'), Referral: w('rujukan', 'referral'), Lainnya: w('lainnya', 'other'),
  Kunjungan: w('kunjungan', 'visit'), Catatan: w('catatan', 'note'),
  Customer: w('Customer', 'customer'), Supplier: w('Supplier', 'supplier'), Both: w('Customer dan Supplier', 'customer and supplier'),
  REIMBURSEMENT: w('reimbursement', 'reimbursement'), VENDOR_PAYMENT: w('pembayaran Supplier', 'supplier payment'), CASH_ADVANCE: w('uang muka karyawan', 'cash advance'), TRAVEL: w('perjalanan dinas', 'business trip'), OTHER: w('lainnya', 'other'),
  JOURNAL: w('jurnal, langsung lunas', 'journal, paid at once'), PURCHASE_INVOICE: w('Invoice Pembelian', 'purchase invoice'),
  draft: w('draft', 'draft'), submit: w('langsung diajukan', 'submitted at once'),
  journal: w('jurnal', 'journal'), sales_invoice: w('Invoice Penjualan', 'sales invoice'), purchase_invoice: w('Invoice Pembelian', 'purchase invoice'),
  payment: w('pembayaran', 'payment'), sales_order: w('Sales Order', 'sales order'), delivery_order: w('Surat Jalan', 'delivery order'), goods_receipt: w('STT', 'goods receipt'),
  quotation: w('Penawaran', 'quotation'), proforma_invoice: w('Proforma Invoice', 'proforma invoice'), purchase_order: w('Purchase Order', 'purchase order'),
  sales_return: w('Retur Penjualan', 'sales return'), purchase_return: w('Retur Pembelian', 'purchase return'), stock_transfer: w('Transfer Stok', 'stock transfer'), stock_opname: w('Stok Opname', 'stock count'),
  production_run: w('Data Produksi', 'production record'), fixed_asset: w('aset tetap', 'fixed asset'), cash_book_draft_row: w('baris Draft Buku Kas', 'cash book draft line'),
  approval_request: w('pengajuan', 'approval request'), payment_request: w('Pengajuan Pembayaran', 'payment request'), payment_request_settlement: w('pertanggungjawaban uang muka', 'advance settlement'),
  daily: w('harian', 'daily'), weekly: w('mingguan', 'weekly'), monthly: w('bulanan', 'monthly'), quarterly: w('tiga bulanan', 'quarterly'), yearly: w('tahunan', 'yearly'),
  sales: w('penjualan', 'sales'), purchase: w('pembelian', 'purchases'), withholding: w('pemotongan', 'withholding'),
  inquiry: w('pertanyaan Customer', 'customer inquiry'), party: w('Customer', 'customer'),
  SALES: w('penjualan', 'sale'), SAMPLE: w('sampel', 'sample'), DONATION: w('sumbangan', 'donation'), REPLACEMENT: w('pengganti barang rusak', 'replacement of damaged goods'),
  CONSIGNMENT_RETURN: w('pengembalian barang titipan', 'return of consigned goods'),
  SHORT: w('kurang diterima', 'less received'), NOT_CHARGED: w('diterima, tidak ditagih', 'received, not charged'),
  TAXABLE: w('kena PPN', 'subject to VAT'), EXEMPT: w('dibebaskan dari PPN', 'VAT exempt'), NOT_TAXABLE: w('tidak kena PPN', 'not subject to VAT'),
  CREDITABLE: w('PPN dikreditkan', 'VAT credited'), NON_CREDITABLE: w('PPN tidak dikreditkan', 'VAT not credited'), SHARED: w('PPN dipakai bersama', 'shared VAT'),
  deposit: w('jadi uang muka', 'kept as a deposit'), refund: w('uang dikembalikan', 'money refunded'), move: w('dipindah ke Invoice lain', 'moved to another invoice'),
  correct: w('nominal pembayaran diperbaiki', 'payment amount corrected'), leave: w('dibiarkan', 'left as it is'),
  PREVENTIVE: w('pencegahan', 'preventive'), CORRECTIVE: w('perbaikan', 'corrective'),
};

export const CLEARED_LABELS_EN: Readonly<Record<string, string>> = {
  accountId: 'account', acquisitionCost: 'acquisition cost', acquisitionDate: 'acquisition date', actualCost: 'actual cost', address: 'address',
  amount: 'amount', assetId: 'EAM asset', bengkel: 'workshop', biaya: 'cost', cashFlowCategory: 'cash flow category', category: 'category', closingBalance: 'closing balance',
  costAccountId: 'cost account', costCenterId: 'cost center', coverageValue: 'coverage', deviasi: 'deviation', dayOfMonth: 'day of the month', defaultExpenseAccountId: 'default expense account',
  description: 'description', documentId: 'document', driverName: 'driver name', dueDate: 'due date', effectiveDate: 'effective date', email: 'email', endDate: 'end date',
  estimatedCost: 'estimated cost', expiryDate: 'expiry date', gaAssetId: 'EAM asset', idealRatePerHour: 'ideal capacity', installedOdometer: 'odometer at installation',
  insuranceClaimNo: 'insurance claim number', intervalDays: 'interval in days', intervalHours: 'interval in hours', intervalKm: 'interval in km', issuedBy: 'issuer',
  issuedNumber: 'document number', itemId: 'item',
  kontak: 'contact', location: 'location', model: 'model', nomorMobil: 'vehicle number', notes: 'notes', odometer: 'odometer', openingBalance: 'opening balance',
  paidAt: 'payment date', phone: 'phone', picUserId: 'person in charge', poNumber: 'PO number', policyNumber: 'policy number', premium: 'premium',
  rangeTested: 'tested range', recipientName: 'recipient name', reorderCycleDays: 'order cycle', reorderSnoozedUntil: 'reorder reminder pause', reportGroup: 'report group',
  salesOwnerId: 'sales owner', serialNumber: 'serial number', size: 'size', sourceNote: 'source note', statementDate: 'statement date', statementDesc: 'statement description', taxId: 'tax ID', terms: 'payment terms',
  vendorName: 'supplier name', warehouseId: 'warehouse', workOrderId: 'work order',
  consignmentOwnerId: 'owner of consigned goods', defaultVatPct: 'default VAT rate', deliveryAccrualFrom: 'start of the revenue accrual', isLandOrBuilding: 'land or building mark',
  pkpSince: 'VAT registered since', pkpUntil: 'VAT registered until', purchaseMonthDepreciationFrom: 'start of depreciation from the month of purchase', sharedVatCreditPct: 'creditable share of input VAT',
  vatStatus: 'VAT status',
};
