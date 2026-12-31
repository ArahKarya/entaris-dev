/**
 * Action and entity names of the audit trail Excel file, the same words the screen shows
 * (client/src/lib/auditDiff.ts, auditDiff in client/src/locales/<lang>/common.json; auditText.test.ts compares them).
 */
import type { Prisma } from '@prisma/client';
import type { Language } from '../../utils/language';
import { AUDIT_NUMBER_FIELDS } from '../auditLogList';
import { labelOf } from './exportText';

const ID = {
  actions: {
    CREATE: 'Buat', UPDATE: 'Ubah', DELETE: 'Hapus', LOGIN: 'Masuk', FIX_ALE_SYNC: 'Perbaikan sinkron ALE',
    FIX_ACCOUNT_BALANCE_DRIFT: 'Perbaikan saldo akun', FIX_ORPHAN_ALE: 'Perbaikan ALE yatim', APPROVE: 'Setujui', REJECT: 'Tolak',
    RETURN: 'Kembalikan', REQUEST_REVISION: 'Minta revisi', RESUBMIT: 'Ajukan ulang', WITHDRAW: 'Tarik pengajuan', RESOLVE_CHECK: 'Hasil dicek',
    RUN_REQUEST: 'Jalankan permintaan AIRA', SUBMIT: 'Ajukan', CANCEL: 'Batalkan', PAY: 'Bayar', CANCEL_PAYMENT: 'Batalkan pembayaran',
    POST: 'Posting', APPROVAL_WITHDRAW: 'Tarik pengajuan', APPROVAL_RESOLVE_CHECK: 'Hasil dicek',
    APPROVAL_SELF_DECISION: 'Putuskan pengajuan sendiri', AIRA_SWITCH_CHANGED: 'Ubah pengaman AIRA', SET_CUTOVER_DATE: 'Tetapkan tanggal saldo awal',
    OPENING_THROUGH_LOCK: 'Saldo awal melewati kunci periode', CANCEL_ASSET_REGISTRATION: 'Batalkan pendaftaran aset',
    CONFIRM_LEGACY_ASSET: 'Konfirmasi aset lama', GR_OVER_RECEIPT_BYPASS: 'Terima melebihi PO',
    GR_PO_LINE_WITHOUT_ITEM: 'Terima baris PO tanpa barang', PI_MATCH_OVERRIDE: 'Setujui selisih dengan PO',
    PRODUCTION_COST_ADHOC: 'Biaya produksi di luar standar', PRODUCTION_HPP_LOWERED: 'Turunkan HPP produksi', MCP_CALL_RESOLVE: 'Periksa panggilan AIRA',
    SERVICE_ACCOUNT_CREATED: 'Buat akun layanan AIRA', OAUTH_CLIENT_APPROVED: 'Setujui sambungan AIRA',
  },
  entities: {
    ai: 'AIRA', approvals: 'Persetujuan', attachments: 'Lampiran', auth: 'Akun dan masuk', backup: 'Cadangan data',
    cash_book_drafts: 'Draft buku kas', chat: 'Percakapan AIRA', coa: 'Bagan akun', crm: 'CRM', customer_deposits: 'Uang muka Customer',
    vendor_deposits: 'Uang muka Supplier', delivery_orders: 'Surat Jalan', files: 'Berkas', fiscal_years: 'Tahun buku', fixed_assets: 'Aset tetap',
    ga: 'Aset dan pemeliharaan', goods_receipts: 'Penerimaan barang', health_check: 'Pemeriksaan data', import: 'Impor data',
    inquiries: 'Pertanyaan Customer', inventory: 'Persediaan dan produksi', item: 'Barang', stock_movement: 'Mutasi stok',
    production: 'Produksi', journals: 'Jurnal', notifications: 'Notifikasi', oauth: 'Sambungan AIRA', parties: 'Customer dan Supplier',
    payment_request_types: 'Jenis pengajuan pembayaran', payment_requests: 'Pengajuan pembayaran', payments: 'Pembayaran',
    period_lock: 'Kunci periode', proforma_invoices: 'Proforma Invoice', project_guarantees: 'Jaminan proyek', purchase: 'Pembelian',
    purchase_orders: 'Purchase Order', quotations: 'Penawaran', reconciliation: 'Rekonsiliasi bank', recurring: 'Transaksi berulang',
    repair: 'Perbaikan data', roles: 'Peran dan izin', sales: 'Penjualan', sales_orders: 'Sales Order', sales_returns: 'Retur penjualan',
    service_items: 'Jasa', settings: 'Pengaturan', stock_opname: 'Stok opname', stock_transfers: 'Transfer stok', system_accounts: 'Akun sistem',
    tax: 'Pajak', telegram: 'Telegram', temporary_delivery_notes: 'Surat Jalan Sementara', users: 'Pengguna', warehouses: 'Gudang',
  },
};

const EN: typeof ID = {
  actions: {
    CREATE: 'Create', UPDATE: 'Update', DELETE: 'Delete', LOGIN: 'Sign in', FIX_ALE_SYNC: 'ALE sync fix',
    FIX_ACCOUNT_BALANCE_DRIFT: 'Account balance fix', FIX_ORPHAN_ALE: 'Orphan ALE fix', APPROVE: 'Approve', REJECT: 'Reject', RETURN: 'Send back',
    REQUEST_REVISION: 'Request revision', RESUBMIT: 'Resubmit', WITHDRAW: 'Withdraw request', RESOLVE_CHECK: 'Result checked',
    RUN_REQUEST: 'Run AIRA request', SUBMIT: 'Submit', CANCEL: 'Cancel', PAY: 'Pay', CANCEL_PAYMENT: 'Cancel payment', POST: 'Post',
    APPROVAL_WITHDRAW: 'Withdraw request', APPROVAL_RESOLVE_CHECK: 'Result checked', APPROVAL_SELF_DECISION: 'Decide own request',
    AIRA_SWITCH_CHANGED: 'Change AIRA guard', SET_CUTOVER_DATE: 'Set opening balance date', OPENING_THROUGH_LOCK: 'Opening balance through period lock',
    CANCEL_ASSET_REGISTRATION: 'Cancel asset registration', CONFIRM_LEGACY_ASSET: 'Confirm legacy asset',
    GR_OVER_RECEIPT_BYPASS: 'Receive more than PO', GR_PO_LINE_WITHOUT_ITEM: 'Receive PO line without item',
    PI_MATCH_OVERRIDE: 'Accept variance with PO', PRODUCTION_COST_ADHOC: 'Production cost outside the standard',
    PRODUCTION_HPP_LOWERED: 'Lower production cost',
    MCP_CALL_RESOLVE: 'Resolve AIRA call', SERVICE_ACCOUNT_CREATED: 'Create AIRA service account', OAUTH_CLIENT_APPROVED: 'Approve AIRA connection',
  },
  entities: {
    ai: 'AIRA', approvals: 'Approvals', attachments: 'Attachments', auth: 'Account and sign-in', backup: 'Backups',
    cash_book_drafts: 'Cash book drafts', chat: 'AIRA chats', coa: 'Chart of accounts', crm: 'CRM', customer_deposits: 'Customer deposits',
    vendor_deposits: 'Supplier deposits', delivery_orders: 'Delivery Orders', files: 'Files', fiscal_years: 'Fiscal years',
    fixed_assets: 'Fixed assets', ga: 'Assets and maintenance', goods_receipts: 'Goods receipts', health_check: 'Data check', import: 'Data import',
    inquiries: 'Customer inquiries', inventory: 'Inventory and production', item: 'Items', stock_movement: 'Stock movements',
    production: 'Production', journals: 'Journals', notifications: 'Notifications', oauth: 'AIRA connections', parties: 'Customers and Suppliers',
    payment_request_types: 'Payment request types', payment_requests: 'Payment requests', payments: 'Payments', period_lock: 'Period lock',
    proforma_invoices: 'Proforma invoices', project_guarantees: 'Project guarantees', purchase: 'Purchases', purchase_orders: 'Purchase orders',
    quotations: 'Quotations', reconciliation: 'Bank reconciliation', recurring: 'Recurring transactions', repair: 'Data repair',
    roles: 'Roles and permissions', sales: 'Sales', sales_orders: 'Sales orders', sales_returns: 'Sales returns', service_items: 'Services',
    settings: 'Settings', stock_opname: 'Stock counts', stock_transfers: 'Stock transfers', system_accounts: 'System accounts', tax: 'Taxes',
    telegram: 'Telegram', temporary_delivery_notes: 'Temporary Delivery Orders', users: 'Users', warehouses: 'Warehouses',
  },
};

/** Names a service or a data repair stores, for the same thing the address of a route names in plural. */
const ENTITY_KEYS: Readonly<Record<string, string>> = {
  user: 'users', auth: 'auth', companysettings: 'settings', approvalrequest: 'approvals', party: 'parties', account: 'coa', journalentry: 'journals',
  payment: 'payments', salesinvoice: 'sales', purchaseinvoice: 'purchase', purchaseinvoicerevision: 'purchase', purchaseorderitem: 'purchase_orders',
  deliveryorder: 'delivery_orders', stockmovement: 'stock_movement', inventoryitem: 'item', productionrun: 'production', fixedasset: 'fixed_assets',
  customerdepositapplication: 'customer_deposits', repairrun: 'repair', repairdecision: 'repair', databaseconstraint: 'repair', chat_session: 'chat',
  aira_switches: 'ai', mcp_calls: 'ai', mcp_oauth_clients: 'oauth', employeeadvanceopening: 'payment_requests',
  project_guarantee: 'project_guarantees', projectguarantee: 'project_guarantees',
};

const text = (lang: Language) => (lang === 'en' ? EN : ID);

export const auditActionText = (lang: Language, action: string): string => labelOf(text(lang).actions, action);

/** What a row is about; an entity without a name stays as stored. */
export function auditEntityText(lang: Language, entityType: string): string {
  const name = entityType.toLowerCase().replace(/-/g, '_');
  const labels: Readonly<Record<string, string>> = text(lang).entities;
  return labels[ENTITY_KEYS[name] ?? name] ?? entityType;
}

/** The document number in the stored values, the new ones first; undefined when there is none. */
export function auditDocumentNumber(log: { oldValues: Prisma.JsonValue; newValues: Prisma.JsonValue }): string | undefined {
  for (const values of [log.newValues, log.oldValues]) {
    if (typeof values !== 'object' || values === null || Array.isArray(values)) continue;
    const field = Object.keys(values).find((key) => AUDIT_NUMBER_FIELDS.has(key) && typeof values[key] === 'string' && values[key]);
    if (field) return values[field] as string;
  }
  return undefined;
}
