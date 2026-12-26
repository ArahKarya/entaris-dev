// Taksonomi RBAC: sumber kebenaran tunggal untuk modul, capability, role bawaan,
// dan matriks izin default (no-regression). Dipakai oleh rbacSeed, permissionService,
// route /api/roles/catalog. Versi client menyalin daftar `module`/`group` dari
// /api/roles/catalog (jangan hardcode ulang di client).

export type PermAction = 'view' | 'edit';

/** Modul = kolom matriks izin (role × modul → view/edit). Dikelompokkan utk UI. */
export interface ModuleDef {
  key: string;
  label: string;
  group: string;
}

export const MODULES: ModuleDef[] = [
  { key: 'sales_order', label: 'Pesanan Penjualan (SO)', group: 'Penjualan' },
  { key: 'delivery_order', label: 'Surat Jalan (DO)', group: 'Penjualan' },
  { key: 'sales_invoice', label: 'Invoice Penjualan', group: 'Penjualan' },
  { key: 'quotation', label: 'Penawaran & Inquiry', group: 'Penjualan' },
  { key: 'proforma_invoice', label: 'Proforma Invoice', group: 'Penjualan' },
  { key: 'crm', label: 'CRM (Tindak Lanjut, Kontak, Aktivitas)', group: 'Penjualan' },
  { key: 'sales_return', label: 'Retur Penjualan', group: 'Penjualan' },
  { key: 'customer_deposit', label: 'Uang Muka Pelanggan', group: 'Penjualan' },
  { key: 'purchase_order', label: 'Pesanan Pembelian (PO)', group: 'Pembelian' },
  { key: 'goods_receipt', label: 'Penerimaan Barang (BPB/STT)', group: 'Pembelian' },
  { key: 'purchase_invoice', label: 'Invoice Pembelian', group: 'Pembelian' },
  { key: 'purchase_return', label: 'Retur Pembelian', group: 'Pembelian' },
  { key: 'vendor_deposit', label: 'Uang Muka Vendor', group: 'Pembelian' },
  { key: 'inventory', label: 'Stok & Gudang', group: 'Stok & Produksi' },
  { key: 'stock_transfer', label: 'Transfer Stok', group: 'Stok & Produksi' },
  { key: 'stock_opname', label: 'Stok Opname', group: 'Stok & Produksi' },
  // Fills in count drafts only; posting stays with stock_opname (owner decision UI/UX 32, routes/stockOpnameGate.ts).
  { key: 'stock_opname_draft', label: 'Draf Stok Opname (tanpa posting)', group: 'Stok & Produksi' },
  { key: 'production', label: 'Produksi', group: 'Stok & Produksi' },
  { key: 'warehouse', label: 'Daftar Gudang', group: 'Stok & Produksi' },
  { key: 'payment', label: 'Transaksi Bank/Kas', group: 'Bank & Kas' },
  { key: 'reconciliation', label: 'Rekonsiliasi Bank', group: 'Bank & Kas' },
  { key: 'recurring', label: 'Transaksi Berulang', group: 'Bank & Kas' },
  { key: 'project_guarantee', label: 'Uang Jaminan Proyek', group: 'Bank & Kas' },
  // Verifikasi & pembayaran Pengajuan Pembayaran (Keuangan). Membuat/melihat pengajuan
  // sendiri & persetujuan atasan TIDAK butuh izin modul ini (semua user login).
  { key: 'payment_request', label: 'Pengajuan Pembayaran (Keuangan)', group: 'Bank & Kas' },
  { key: 'coa', label: 'Bagan Akun (COA)', group: 'Akuntansi' },
  { key: 'journal', label: 'Buku Besar / Jurnal', group: 'Akuntansi' },
  { key: 'fixed_assets', label: 'Aset Tetap', group: 'Akuntansi' },
  { key: 'approvals', label: 'Approval (pengajuan)', group: 'Akuntansi' },
  { key: 'ga_assets', label: 'Aset', group: 'EAM · Manajemen Aset' },
  { key: 'ga_vehicle', label: 'Kendaraan', group: 'EAM · Manajemen Aset' },
  { key: 'ga_building', label: 'Gedung & Sewa', group: 'EAM · Manajemen Aset' },
  { key: 'ga_equipment', label: 'Equipment & Kalibrasi', group: 'EAM · Manajemen Aset' },
  { key: 'ga_maintenance', label: 'Maintenance & Work Order', group: 'EAM · Manajemen Aset' },
  { key: 'ga_material_request', label: 'Permintaan Barang (MR)', group: 'EAM · Manajemen Aset' },
  { key: 'ga_inventory', label: 'Inventaris (Sparepart/ATK)', group: 'EAM · Manajemen Aset' },
  { key: 'ga_documents', label: 'Dokumen Legal & Sertifikat', group: 'EAM · Manajemen Aset' },
  { key: 'ga_master', label: 'Master Data EAM', group: 'EAM · Manajemen Aset' },
  { key: 'reports', label: 'Laporan', group: 'Laporan' },
  { key: 'parties', label: 'Pelanggan & Vendor', group: 'Master Data' },
  { key: 'settings', label: 'Pengaturan', group: 'Sistem' },
  { key: 'users', label: 'Manajemen User', group: 'Sistem' },
  { key: 'audit', label: 'Jejak Audit & Sistem', group: 'Sistem' },];

export const MODULE_KEYS = MODULES.map((m) => m.key);

/** Capability = hak sensitif di luar view/edit (default hanya super-admin/Admin). */
export interface CapabilityDef {
  key: string;
  label: string;
}

export const CAPABILITIES: CapabilityDef[] = [
  { key: 'doc.cancel', label: 'Batalkan / finalisasi dokumen (cancel, hapus posting, finalize opname, tutup buku)' },
  { key: 'approval.decide', label: 'Putuskan pengajuan orang lain (setujui/tolak/minta revisi), sesuai peran penyetuju di aturan approval' },
  // Default Admin only, like period.lock (E7-R2, owner decision step 8 #26): not in DEFAULT_CAPS and no
  // BACKFILL_CAPS entry, so a custom role that managed rules through approval.decide loses it.
  { key: 'approval.manage_rules', label: 'Kelola aturan approval (tipe dokumen, nilai minimum, peran penyetuju)' },
  { key: 'approval.bypass', label: 'Lewati antrian approval (pengajuan langsung diproses)' },
  { key: 'approval.view_all', label: 'Lihat semua pengajuan (bukan hanya milik sendiri)' },
  { key: 'inventory.negative_stock', label: 'Bypass validasi stok minus' },
  { key: 'rbac.manage', label: 'Kelola Role & Hak Akses' },
  // Default Admin only (super-admin): not in DEFAULT_CAPS and no BACKFILL_CAPS entry. An Admin can grant it per role.
  { key: 'period.lock', label: 'Kunci / buka kunci periode bulanan' },
  // Default Admin only, like period.lock (owner decision step 4 #1). Deposit, project guarantee and
  // employee register accounts stay closed to manual journals even with this right
  // (services/ledger/accountGuard.ts manualJournalRule, owner decision step 10 #14).
  { key: 'journal.control', label: 'Jurnal manual ke akun kontrol (piutang, hutang, persediaan, PPN, hutang belum ditagih, aset tetap, akumulasi penyusutan)' },
  // Default Admin only, like period.lock (owner decision step 6 #12): cost lines of a production run
  // without a master standard (services/production/productionCostContext.ts resolveConversionCosts),
  // and creating or changing a master standard (routes/inventory/productionCostStandards.ts).
  { key: 'production.cost_adhoc', label: 'Biaya produksi ad-hoc (baris biaya tanpa standar biaya; buat/ubah standar biaya)' },
  // Default Admin only, like period.lock (owner decision step 6 #13): a production run's HPP set by hand
  // or a main output price typed, both at most the computed cost (services/production/productionCostContext.ts).
  { key: 'production.hpp_override', label: 'Ubah HPP produksi (HPP manual atau harga hasil diketik, paling tinggi sebesar hitungan sistem)' },
  // With the payment module right (owner decision step 8 #18): the cash refund of a Customer or
  // Supplier deposit (POST /customer-deposits/:id/refund, /vendor-deposits/:id/refund with cashAmount).
  // Admin and Accountant hold it (DEFAULT_CAPS, BACKFILL_CAPS); an offset alone does not need it.
  { key: 'deposit.refund', label: 'Refund uang muka (kas dikembalikan ke Customer atau dari Supplier)' },
];

export const CAPABILITY_KEYS = CAPABILITIES.map((c) => c.key);

/** Role bawaan (key = nilai User.role lama, JANGAN diubah agar data lama valid). */
export interface BuiltinRoleDef {
  key: string;
  name: string;
  description: string;
  isSuperAdmin: boolean;
}

export const BUILTIN_ROLES: BuiltinRoleDef[] = [
  { key: 'Admin', name: 'Admin', description: 'Akses penuh sistem (super-admin, tidak bisa dibatasi).', isSuperAdmin: true },
  { key: 'Accountant', name: 'Akuntan / Keuangan', description: 'Operasional keuangan, penjualan, pembelian, stok.', isSuperAdmin: false },
  { key: 'StaffProduksi', name: 'Staff Produksi', description: 'Operasional pembelian, stok, produksi, surat jalan.', isSuperAdmin: false },
  { key: 'Viewer', name: 'Viewer', description: 'Hanya melihat (read-only).', isSuperAdmin: false },
];

/**
 * Default permissions per built-in role ('edit' implies view). Admin is super-admin and is not listed;
 * capabilities per role are in DEFAULT_CAPS.
 */
export const DEFAULT_MATRIX: Record<string, Record<string, PermAction>> = {
  Accountant: {
    sales_order: 'edit', delivery_order: 'edit', sales_invoice: 'edit', quotation: 'edit', proforma_invoice: 'edit', crm: 'edit',
    sales_return: 'edit', customer_deposit: 'edit',
    purchase_order: 'edit', goods_receipt: 'edit', purchase_invoice: 'edit', purchase_return: 'edit', vendor_deposit: 'edit',
    inventory: 'edit', stock_transfer: 'edit', stock_opname: 'edit', production: 'edit', warehouse: 'edit',
    payment: 'edit', reconciliation: 'edit', recurring: 'edit', project_guarantee: 'edit', payment_request: 'edit',
    coa: 'view', journal: 'edit', fixed_assets: 'edit', approvals: 'edit',
    reports: 'view', parties: 'edit',
  },
  StaffProduksi: {
    sales_order: 'edit', delivery_order: 'edit', sales_return: 'edit',
    purchase_order: 'edit', goods_receipt: 'edit', purchase_invoice: 'edit', purchase_return: 'edit', vendor_deposit: 'view',
    inventory: 'edit', stock_transfer: 'edit', stock_opname_draft: 'edit', production: 'edit', warehouse: 'view',
    approvals: 'edit', parties: 'edit',
  },
  Viewer: {
    sales_order: 'view', delivery_order: 'view', sales_invoice: 'view', quotation: 'view', proforma_invoice: 'view', crm: 'view',
    purchase_order: 'view', goods_receipt: 'view',
    inventory: 'view', payment: 'view', project_guarantee: 'view',
    coa: 'view', journal: 'view', fixed_assets: 'view', reports: 'view',
  },
};

/**
 * Modules whose DEFAULT_MATRIX permissions ensureRbacSeed backfills into existing system roles, once per key
 * (only when no RolePermission exists for it) so permissions an Admin revoked are not restored on every boot.
 * purchase_return follows purchase_invoice (owner decision #19); on an existing database the loose SQL
 * 20261130900000_purchase_return_permissions.sql copies it to every role first, so this only fills a
 * database whose roles had no purchase_invoice rows.
 * A module that only one built-in role holds goes into BACKFILL_CAPS (`modules`) instead: with that one right
 * revoked no row is left here to tell it was ever given.
 */
export const BACKFILL_MODULES: string[] = ['project_guarantee', 'payment_request', 'crm', 'purchase_return'];

/** Default capabilities per non-super built-in role. */
export const DEFAULT_CAPS: Record<string, string[]> = {
  Accountant: ['doc.cancel', 'deposit.refund'],
  StaffProduksi: [],
  Viewer: [],
};

/** One-time grant of capabilities and module rights to an existing built-in role (see BACKFILL_CAPS). */
export interface CapBackfill {
  /** Marker key in data_fix_markers. Never edit or reuse a key; add a new entry instead. */
  key: string;
  role: string;
  caps: readonly string[];
  /** Module rights; also add them to DEFAULT_MATRIX. */
  modules?: Readonly<Record<string, 'view' | 'edit'>>;
}

/**
 * Capabilities ensureRbacSeed grants once per database to existing system roles, so a new requireCap
 * gate does not take a right away from roles that had it before. Each key runs once (marker in
 * data_fix_markers): a cap an Admin later removes is never re-added. Also add the caps to DEFAULT_CAPS
 * so fresh databases match, and ship the entry with (or before) the gate that needs it.
 */
export const BACKFILL_CAPS: readonly CapBackfill[] = [
  // Stock movement edit (PUT /inventory/movements/:id) now needs doc.cancel; Accountant keeps it and
  // the document cancels it already performed through its module rights.
  { key: 'e1-accountant-doc-cancel', role: 'Accountant', caps: ['doc.cancel'] },
  // The cash refund of a deposit now needs deposit.refund (plan step 8 PR-8.D3a, owner decision #18).
  { key: 'e8-accountant-deposit-refund', role: 'Accountant', caps: ['deposit.refund'] },
  // Production staff fill in stock count drafts (UI/UX 32, owner decision).
  { key: 's14-staffproduksi-opname-draft', role: 'StaffProduksi', caps: [], modules: { stock_opname_draft: 'edit' } },
];
