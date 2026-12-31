/**
 * Texts of the Excel files the server builds (id / en): headers and value labels, the same words the
 * screens use (client/src/locales, client/src/lib/status.ts). `{0}` is filled in by fillText().
 */
import { startOfBusinessDay } from '../../utils/businessDate';
import type { Language } from '../../utils/language';

const ID = {
  yes: 'Ya',
  no: 'Tidak',
  invoiceStatus: {
    Draft: 'Draft', Submitted: 'Belum Lunas', Paid: 'Lunas', PartiallyPaid: 'Dibayar Sebagian', Overdue: 'Jatuh Tempo',
    Cancelled: 'Dibatalkan',
  },
  overdueStatus: '{0} (Jatuh Tempo)',
  cash: {
    date: 'Tanggal', number: 'Nomor', source: 'Sumber', type: 'Tipe', direction: 'Arah', party: 'Pihak', account: 'Akun Kas/Bank',
    notes: 'Keterangan', reference: 'Referensi', in: 'Masuk', out: 'Keluar', status: 'Status',
    kinds: {
      Receive: 'Penerimaan', Pay: 'Pembayaran', VendorDeposit: 'Uang Muka Supplier', CustomerDeposit: 'Uang Muka Customer',
      VendorRefund: 'Refund Supplier', CustomerRefund: 'Refund Customer', VendorDepositRefund: 'Refund Uang Muka Supplier',
      CustomerDepositRefund: 'Refund Uang Muka Customer', Transfer: 'Pinbuk', Expense: 'Kas Keluar (Jurnal)',
      JournalIn: 'Kas Masuk (Jurnal)',
    },
    directions: {
      in: 'Masuk', out: 'Keluar',
    },
    sources: {
      journal: 'Jurnal', payment: 'Pembayaran',
    },
    statuses: {
      Draft: 'Draft', Submitted: 'Diposting', Cancelled: 'Dibatalkan',
    },
  },
  sales: {
    date: 'Tanggal', documentNumber: 'Nomor Dokumen', customer: 'Customer', phone: 'Telepon', dueDate: 'Jatuh Tempo',
    itemType: 'Jenis Item', productName: 'Nama Produk', description: 'Deskripsi', qty: 'Qty', unit: 'Unit', unitPrice: 'Harga Satuan',
    discountPct: 'Diskon (%)', vatPct: 'PPN (%)', pphPct: 'PPh (%)', itemSubtotal: 'Subtotal Item', invoiceTotal: 'Total Invoice',
    paid: 'Sudah Dibayar', returned: 'Retur', arAdjustment: 'Penyesuaian Piutang', outstanding: 'Sisa Tagihan', status: 'Status',
    notes: 'Catatan', service: 'Jasa', product: 'Produk',
  },
  purchase: {
    date: 'Tanggal', documentNumber: 'Nomor Dokumen', supplier: 'Supplier', phone: 'Telepon', dueDate: 'Jatuh Tempo',
    productName: 'Nama Produk', description: 'Deskripsi', qty: 'Qty', unit: 'Unit', unitPrice: 'Harga Satuan', discountPct: 'Diskon (%)',
    vatPct: 'PPN (%)', vatTreatment: 'Perlakuan PPN', vatCredited: 'PPN dikreditkan', pphPct: 'PPh (%)', itemDeduction: 'Potongan Item', itemSubtotal: 'Subtotal Item', quality: 'Kualitas',
    refraction: 'Refaksi (Kg)', truckWeight: 'Timbangan Truk (Kg)', receivedWeight: 'Timbangan Diterima (Kg)', vehicleNo: 'Nomor Mobil',
    invoiceTotal: 'Total Invoice', paid: 'Sudah Dibayar', returned: 'Retur', outstanding: 'Sisa Tagihan', status: 'Status',
    notes: 'Catatan',
    treatments: { CREDITABLE: 'Dikreditkan', NON_CREDITABLE: 'Tidak dikreditkan', SHARED: 'Dipakai bersama ({0}%)' },
  },
  quotation: {
    number: 'No. Penawaran', date: 'Tanggal', validUntil: 'Berlaku Sampai', customer: 'Customer', status: 'Status',
    productName: 'Nama Produk', qty: 'Qty', unit: 'Unit', unitPrice: 'Harga Satuan', discountPct: 'Diskon (%)', vatPct: 'PPN (%)',
    pphPct: 'PPh (%)', itemSubtotal: 'Subtotal Item', grandTotal: 'Grand Total Penawaran', salesInvoice: 'Invoice Penjualan',
    notes: 'Catatan',
    statuses: {
      Draft: 'Draft', Sent: 'Terkirim', Accepted: 'Diterima', Rejected: 'Ditolak', Expired: 'Kedaluwarsa', Cancelled: 'Dibatalkan',
      Converted: 'Dikonversi',
    },
  },
  paymentRequest: {
    number: 'Nomor', date: 'Tanggal', requester: 'Pengaju', type: 'Jenis', purpose: 'Keperluan', payee: 'Penerima',
    neededBy: 'Dibutuhkan Tanggal', total: 'Total', status: 'Status', paidAt: 'Tanggal Bayar', advanceAmount: 'Jumlah Uang Muka',
    age: 'Umur (hari)', settlementStatus: 'Status Pertanggungjawaban', overdue: 'Lewat {0} hari',
    statuses: {
      DRAFT: 'Draft', SUBMITTED: 'Menunggu Atasan', PENDING_FINANCE: 'Verifikasi Keuangan', PENDING_DIRECTOR: 'Menunggu Direktur',
      APPROVED: 'Siap Dibayar', PAID: 'Dibayar', REJECTED: 'Ditolak', REVISION: 'Perlu Revisi', CANCELLED: 'Dibatalkan',
    },
    settlementStatuses: {
      OPEN: 'Belum Dipertanggungjawabkan', SUBMITTED: 'Menunggu Atasan', PENDING_FINANCE: 'Verifikasi Keuangan', REVISION: 'Perlu Revisi',
      SETTLED: 'Sudah Dipertanggungjawabkan',
    },
  },
  audit: {
    time: 'Waktu', user: 'Pengguna', email: 'Email', action: 'Aksi', actionCode: 'Kode Aksi', entity: 'Entitas', documentNumber: 'Nomor dokumen',
    entityId: 'ID Entitas', ipAddress: 'Alamat IP', oldValues: 'Nilai Lama', newValues: 'Nilai Baru',
  },
  ledger: {
    number: 'No. Akun', name: 'Nama Akun', date: 'Tanggal', journal: 'No. Jurnal', description: 'Keterangan', debit: 'Debit (Rp)', credit: 'Kredit (Rp)',
    balance: 'Saldo (Rp)', opening: '── SALDO AWAL ──', total: '── TOTAL ──',
  },
  guarantee: {
    number: 'Nomor', date: 'Tanggal setor', party: 'Pemberi proyek', type: 'Jenis', project: 'Nama proyek', reference: 'No. referensi',
    due: 'Jatuh tempo kembali', amount: 'Jumlah disetor', returned: 'Dikembalikan', forfeited: 'Hangus', outstanding: 'Sisa', status: 'Status',
    account: 'Akun pemegang saldo', inLedger: 'Dihitung di buku besar', yes: 'Ya', no: 'Belum', notes: 'Catatan',
    types: { Penawaran: 'Penawaran', Pelaksanaan: 'Pelaksanaan', Pemeliharaan: 'Pemeliharaan', Lainnya: 'Lainnya' },
    statuses: { Disetor: 'Disetor', Selesai: 'Selesai', Dibatalkan: 'Dibatalkan' },
  },
  schedule: {
    number: 'No. Invoice', customer: 'Customer', supplier: 'Supplier', date: 'Tanggal', dueDate: 'Jatuh Tempo',
    invoiceTotal: 'Total Invoice', outstanding: 'Sisa Tagihan (Rp)', daysLeft: 'Sisa Hari', status: 'Status',
    statuses: {
      overdue: 'Jatuh Tempo', due_soon: 'Segera', on_track: 'Belum jatuh tempo',
    },
  },
};

export type ExportText = typeof ID;

const EN: ExportText = {
  yes: 'Yes',
  no: 'No',
  invoiceStatus: {
    Draft: 'Draft', Submitted: 'Unpaid', Paid: 'Paid', PartiallyPaid: 'Partially paid', Overdue: 'Overdue', Cancelled: 'Cancelled',
  },
  overdueStatus: '{0} (overdue)',
  cash: {
    date: 'Date', number: 'Number', source: 'Source', type: 'Type', direction: 'Direction', party: 'Party', account: 'Cash/bank account',
    notes: 'Description', reference: 'Reference', in: 'In', out: 'Out', status: 'Status',
    kinds: {
      Receive: 'Receipt', Pay: 'Payment', VendorDeposit: 'Supplier Deposit', CustomerDeposit: 'Customer Deposit',
      VendorRefund: 'Supplier refund', CustomerRefund: 'Customer refund', VendorDepositRefund: 'Supplier deposit refund',
      CustomerDepositRefund: 'Customer deposit refund', Transfer: 'Bank transfer', Expense: 'Cash out (journal)',
      JournalIn: 'Cash in (journal)',
    },
    directions: {
      in: 'In', out: 'Out',
    },
    sources: {
      journal: 'Journal', payment: 'Payment',
    },
    statuses: {
      Draft: 'Draft', Submitted: 'Posted', Cancelled: 'Cancelled',
    },
  },
  sales: {
    date: 'Date', documentNumber: 'Document number', customer: 'Customer', phone: 'Phone', dueDate: 'Due date', itemType: 'Item type',
    productName: 'Product name', description: 'Description', qty: 'Qty', unit: 'Unit', unitPrice: 'Unit price',
    discountPct: 'Discount (%)', vatPct: 'VAT (%)', pphPct: 'Income tax (%)', itemSubtotal: 'Item subtotal', invoiceTotal: 'Invoice total',
    paid: 'Paid', returned: 'Returned', arAdjustment: 'Receivable Adjustment', outstanding: 'Outstanding', status: 'Status',
    notes: 'Notes', service: 'Service', product: 'Product',
  },
  purchase: {
    date: 'Date', documentNumber: 'Document No.', supplier: 'Supplier', phone: 'Phone', dueDate: 'Due Date', productName: 'Product Name',
    description: 'Description', qty: 'Qty', unit: 'Unit', unitPrice: 'Unit Price', discountPct: 'Discount (%)', vatPct: 'VAT (%)',
    vatTreatment: 'VAT treatment', vatCredited: 'Credited VAT', pphPct: 'PPh (%)', itemDeduction: 'Item Deduction', itemSubtotal: 'Item Subtotal', quality: 'Quality', refraction: 'Refraction (Kg)',
    truckWeight: 'Truck Weight (Kg)', receivedWeight: 'Received Weight (Kg)', vehicleNo: 'Vehicle No.', invoiceTotal: 'Invoice Total',
    paid: 'Paid', returned: 'Returned', outstanding: 'Outstanding', status: 'Status', notes: 'Notes',
    treatments: { CREDITABLE: 'Credited', NON_CREDITABLE: 'Not credited', SHARED: 'Shared use ({0}%)' },
  },
  quotation: {
    number: 'Quotation No.', date: 'Date', validUntil: 'Valid until', customer: 'Customer', status: 'Status', productName: 'Product name',
    qty: 'Qty', unit: 'Unit', unitPrice: 'Unit price', discountPct: 'Discount (%)', vatPct: 'VAT (%)', pphPct: 'Income tax (PPh) (%)',
    itemSubtotal: 'Item subtotal', grandTotal: 'Quotation grand total', salesInvoice: 'Sales Invoice', notes: 'Notes',
    statuses: {
      Draft: 'Draft', Sent: 'Sent', Accepted: 'Accepted', Rejected: 'Rejected', Expired: 'Expired', Cancelled: 'Cancelled',
      Converted: 'Converted',
    },
  },
  paymentRequest: {
    number: 'Number', date: 'Date', requester: 'Requester', type: 'Type', purpose: 'Purpose', payee: 'Payee', neededBy: 'Needed by',
    total: 'Total', status: 'Status', paidAt: 'Payment date', advanceAmount: 'Advance amount', age: 'Age (days)',
    settlementStatus: 'Settlement status', overdue: 'Over {0} days',
    statuses: {
      DRAFT: 'Draft', SUBMITTED: 'Awaiting manager', PENDING_FINANCE: 'Finance review', PENDING_DIRECTOR: 'Awaiting director',
      APPROVED: 'Ready to pay', PAID: 'Paid', REJECTED: 'Rejected', REVISION: 'Needs revision', CANCELLED: 'Cancelled',
    },
    settlementStatuses: {
      OPEN: 'Not accounted for', SUBMITTED: 'Awaiting manager', PENDING_FINANCE: 'Finance review', REVISION: 'Needs revision',
      SETTLED: 'Accounted for',
    },
  },
  audit: {
    time: 'Time', user: 'User', email: 'Email', action: 'Action', actionCode: 'Action code', entity: 'Entity', documentNumber: 'Document number',
    entityId: 'Entity ID', ipAddress: 'IP address', oldValues: 'Old values', newValues: 'New values',
  },
  ledger: {
    number: 'Account No.', name: 'Account Name', date: 'Date', journal: 'Journal No.', description: 'Description', debit: 'Debit (Rp)', credit: 'Credit (Rp)',
    balance: 'Balance (Rp)', opening: '── OPENING BALANCE ──', total: '── TOTAL ──',
  },
  guarantee: {
    number: 'Number', date: 'Deposit date', party: 'Project owner', type: 'Type', project: 'Project name', reference: 'Reference no.',
    due: 'Expected return date', amount: 'Amount deposited', returned: 'Returned', forfeited: 'Forfeited', outstanding: 'Outstanding', status: 'Status',
    account: 'Account holding the balance', inLedger: 'In the General Ledger', yes: 'Yes', no: 'Not yet', notes: 'Notes',
    types: { Penawaran: 'Bid', Pelaksanaan: 'Performance', Pemeliharaan: 'Maintenance', Lainnya: 'Other' },
    statuses: { Disetor: 'Deposited', Selesai: 'Completed', Dibatalkan: 'Cancelled' },
  },
  schedule: {
    number: 'Invoice No.', customer: 'Customer', supplier: 'Supplier', date: 'Date', dueDate: 'Due Date', invoiceTotal: 'Invoice total',
    outstanding: 'Outstanding (Rp)', daysLeft: 'Days Left', status: 'Status',
    statuses: {
      overdue: 'Overdue', due_soon: 'Due soon', on_track: 'Not due yet',
    },
  },
};

export const exportText = (lang: Language): ExportText => (lang === 'en' ? EN : ID);

export const fillText = (template: string, value: string | number): string => template.replace('{0}', String(value));

/** The label of a stored value; one this table does not know is shown as stored. */
export const labelOf = (labels: Readonly<Record<string, string>>, value: string | null | undefined): string =>
  value ? labels[value] ?? value : '';

interface DateText {
  date: (value: Date | string | null | undefined) => string;
  dateTime: (value: Date) => string;
}

/** Dates as the screens show them ("03 Okt 2026"), on the business day. */
export function dateText(lang: Language): DateText {
  const locale = lang === 'en' ? 'en-US' : 'id-ID';
  const offsetMs = startOfBusinessDay('2000-01-01').getTime() - Date.UTC(2000, 0, 1);
  const day = new Intl.DateTimeFormat(locale, { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });
  const local = (value: Date | string) => new Date(new Date(value).getTime() - offsetMs);
  const date: DateText['date'] = (value) => (value ? day.format(local(value)) : '');
  return { date, dateTime: (value) => `${date(value)} ${time.format(local(value))}` };
}
