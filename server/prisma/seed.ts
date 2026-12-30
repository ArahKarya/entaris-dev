import { PrismaClient, AccountType, RootType, PartyType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import bcrypt from 'bcrypt';
import "dotenv/config";
import { shouldSeedAccruedExpense } from './seedAccruedExpense';
import { seedAssetDisposalMapping } from './seedAssetDisposal';
import { seedStep12Accounts } from './seedStep12Accounts';
import { SEED_REPORT_PATTERN } from './seedReportPattern';

// Kept in sync with prisma/migrations/2026100700000_payment_requests.sql (the
// runtime image ships prisma/ but not src/, so this cannot import from src).
const DEFAULT_PAYMENT_REQUEST_TYPES = [
  { code: 'REIMBURSE', name: 'Reimbursement', kind: 'REIMBURSEMENT', requiresAttachment: true, requiresSettlement: false, sortOrder: 10,
    description: 'Penggantian biaya yang sudah dibayar karyawan dengan uang pribadi. Wajib melampirkan nota/kuitansi.' },
  { code: 'VENDOR', name: 'Pembayaran Vendor', kind: 'VENDOR_PAYMENT', requiresAttachment: true, requiresSettlement: false, sortOrder: 20,
    description: 'Pembayaran langsung ke vendor/pemasok di luar faktur pembelian. Lampirkan tagihan/invoice vendor.' },
  { code: 'CASH_ADV', name: 'Uang Muka Operasional', kind: 'CASH_ADVANCE', requiresAttachment: false, requiresSettlement: true, sortOrder: 30,
    description: 'Uang muka untuk kebutuhan operasional; wajib dipertanggungjawabkan setelah dipakai.' },
  { code: 'TRAVEL', name: 'Perjalanan Dinas', kind: 'TRAVEL', requiresAttachment: false, requiresSettlement: true, sortOrder: 40,
    description: 'Uang muka perjalanan dinas (transport, akomodasi, uang harian); wajib dipertanggungjawabkan.' },
  { code: 'ENTERTAIN', name: 'Jamuan/Entertainment', kind: 'OTHER', requiresAttachment: true, requiresSettlement: false, sortOrder: 50,
    description: 'Biaya jamuan tamu/relasi bisnis. Lampirkan nota dan daftar nominatif.' },
  { code: 'OFFICE', name: 'Operasional Kantor', kind: 'OTHER', requiresAttachment: false, requiresSettlement: false, sortOrder: 60,
    description: 'Kebutuhan operasional kantor (ATK, konsumsi rapat, kebersihan, dll).' },
  { code: 'OTHER', name: 'Lain-lain', kind: 'OTHER', requiresAttachment: false, requiresSettlement: false, sortOrder: 90,
    description: 'Pengajuan pembayaran lain yang tidak termasuk jenis di atas.' },
];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool as any);
const prisma = new PrismaClient({ adapter });

async function main() {
  console.log('Seeding Entaris...');

  // 1. Seed Fiscal Year
  await prisma.fiscalYear.upsert({
    where: { name: '2026' },
    update: {},
    create: {
      name: '2026',
      startDate: new Date('2026-01-01'),
      endDate: new Date('2026-12-31'),
    },
  });
  console.log('- Created Fiscal Year: 2026');

  // 2. Seed Users
  const defaultPassword = await bcrypt.hash('Admin123!', 12);
  const adminPassword = await bcrypt.hash('Adminentaris123!dsw', 12);

  const users = [
    { username: 'admin',    fullName: 'Administrator',   email: 'admin@entaris.demo',     role: 'Admin',         password: adminPassword   },
    { username: 'staff',    fullName: 'Staff Keuangan',  email: 'staff@entaris.demo',     role: 'Accountant',    password: defaultPassword },
    { username: 'produksi', fullName: 'Staff Produksi',  email: 'produksi@entaris.demo',  role: 'StaffProduksi', password: defaultPassword },
    { username: 'viewer',   fullName: 'Viewer',          email: 'viewer@entaris.demo',    role: 'Viewer',        password: defaultPassword },
  ];

  for (const u of users) {
    // Look up by username first so existing rows seeded with an older email
    // domain (e.g. @keuangan.local) are migrated to the new email instead of
    // colliding on the unique username. Fall back to email for rows whose
    // username was changed.
    const existing =
      (await prisma.user.findUnique({ where: { username: u.username } })) ??
      (await prisma.user.findUnique({ where: { email: u.email } }));

    if (existing) {
      // Only migrate the identifiers. Never reset the password (or role/name)
      // of an existing user — re-running the seed must not undo admin changes.
      if (existing.username !== u.username || existing.email !== u.email) {
        await prisma.user.update({
          where: { id: existing.id },
          data: { username: u.username, email: u.email },
        });
      }
      console.log(`- Kept existing User: ${u.email}`);
      continue;
    } else {
      await prisma.user.create({
        data: {
          username: u.username,
          fullName: u.fullName,
          email: u.email,
          passwordHash: u.password,
          role: u.role,
        },
      });
    }
    console.log(`- Created User: ${u.email} (${u.role})`);
  }

  // 3. Seed COA — Standard Chart of Accounts (Indonesian PSAK baseline)
  const A = AccountType.ASSET;
  const L = AccountType.LIABILITY;
  const E = AccountType.EQUITY;
  const R = AccountType.REVENUE;
  const X = AccountType.EXPENSE;

  const coa: {
    accountNumber: string;
    name: string;
    accountType: AccountType;
    rootType: RootType;
    isGroup: boolean;
    parentNumber?: string;
  }[] = [
    // ═══════════════════════════════════════════
    // 1. ASET
    // ═══════════════════════════════════════════
    { accountNumber: '1', name: 'Aset', accountType: A, rootType: RootType.ASSET, isGroup: true },

    // 1.1 Kas & Bank
    { accountNumber: '1.1', name: 'Kas & Bank', accountType: A, rootType: RootType.ASSET, isGroup: true, parentNumber: '1' },
    { accountNumber: '1.1.1', name: 'Petty Cash', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.1' },
    { accountNumber: '1.1.2', name: 'Bank BRI', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.1' },
    { accountNumber: '1.1.3', name: 'Bank Mandiri', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.1' },
    { accountNumber: '1.1.4', name: 'Bank BRI 2', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.1' },
    { accountNumber: '1.1.5', name: 'Bank BCA', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.1' },

    // 1.2 Piutang Usaha
    { accountNumber: '1.2', name: 'Piutang Usaha', accountType: A, rootType: RootType.ASSET, isGroup: true, parentNumber: '1' },
    { accountNumber: '1.2.1', name: 'Piutang Usaha (Dagang)', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.2' },
    { accountNumber: '1.2.2', name: 'Piutang Karyawan', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.2' },
    { accountNumber: '1.2.3', name: 'Piutang Owner', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.2' },
    { accountNumber: '1.2.4', name: 'Piutang Lain-lain', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.2' },
    { accountNumber: '1.2.5', name: 'Cadangan Kerugian Piutang', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.2' },

    // 1.3 Uang Muka Pembelian
    { accountNumber: '1.3', name: 'Uang Muka Pembelian', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1' },

    // 1.4 Persediaan
    { accountNumber: '1.4', name: 'Persediaan', accountType: A, rootType: RootType.ASSET, isGroup: true, parentNumber: '1' },
    { accountNumber: '1.4.0', name: 'Persediaan (Umum)', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.4' },
    { accountNumber: '1.4.1', name: 'Persediaan Bahan Baku', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.4' },
    { accountNumber: '1.4.2', name: 'Persediaan Barang Jadi', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.4' },
    { accountNumber: '1.4.3', name: 'Persediaan Barang Dagang', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.4' },

    // 1.5 Aset Lancar Lainnya
    { accountNumber: '1.5', name: 'Aset Lancar Lainnya', accountType: A, rootType: RootType.ASSET, isGroup: true, parentNumber: '1' },
    { accountNumber: '1.5.1', name: 'Sewa Gedung Dibayar Dimuka', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.5' },
    { accountNumber: '1.5.2', name: 'Asuransi Dibayar Dimuka', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.5' },
    { accountNumber: '1.5.3', name: 'PPN Masukan', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.5' },
    { accountNumber: '1.5.4', name: 'PPh 23 Penjualan', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.5' },
    { accountNumber: '1.5.5', name: 'PPh Ps.4(2) Penjualan', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.5' },

    // 1.6 Aset Tetap
    { accountNumber: '1.6', name: 'Aset Tetap', accountType: A, rootType: RootType.ASSET, isGroup: true, parentNumber: '1' },
    { accountNumber: '1.6.1', name: 'Tanah', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.6' },
    { accountNumber: '1.6.2', name: 'Gedung', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.6' },
    { accountNumber: '1.6.3', name: 'Kendaraan', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.6' },
    { accountNumber: '1.6.4', name: 'Mesin', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.6' },
    { accountNumber: '1.6.5', name: 'Inventaris Kantor', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.6' },

    // 1.7 Akumulasi Depresiasi Aset Tetap
    { accountNumber: '1.7', name: 'Akumulasi Depresiasi Aset Tetap', accountType: A, rootType: RootType.ASSET, isGroup: true, parentNumber: '1' },
    { accountNumber: '1.7.1', name: 'Akumulasi Penyusutan Gedung', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.7' },
    { accountNumber: '1.7.2', name: 'Akumulasi Penyusutan Kendaraan', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.7' },
    { accountNumber: '1.7.3', name: 'Akumulasi Penyusutan Mesin', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.7' },
    { accountNumber: '1.7.4', name: 'Akumulasi Penyusutan Inventaris Kantor', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1.7' },

    // 1.8 Uang Jaminan Proyek (jaminan tender/pelaksanaan ke pemberi proyek)
    { accountNumber: '1.8', name: 'Uang Jaminan Proyek', accountType: A, rootType: RootType.ASSET, isGroup: false, parentNumber: '1' },

    // ═══════════════════════════════════════════
    // 2. LIABILITAS
    // ═══════════════════════════════════════════
    { accountNumber: '2', name: 'Liabilitas', accountType: L, rootType: RootType.LIABILITY, isGroup: true },

    // 2.1 Hutang Usaha
    { accountNumber: '2.1', name: 'Hutang Usaha', accountType: L, rootType: RootType.LIABILITY, isGroup: true, parentNumber: '2' },
    { accountNumber: '2.1.1', name: 'Hutang Usaha (Dagang)', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.1' },
    { accountNumber: '2.1.2', name: 'Uang Muka Penjualan', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.1' },

    // 2.2 Kewajiban Jangka Pendek Lainnya
    { accountNumber: '2.2', name: 'Kewajiban Jangka Pendek Lainnya', accountType: L, rootType: RootType.LIABILITY, isGroup: true, parentNumber: '2' },
    { accountNumber: '2.2.1', name: 'PPN Keluaran', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.2' },
    { accountNumber: '2.2.2', name: 'PPh 23 Pembelian', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.2' },
    { accountNumber: '2.2.3', name: 'Hutang Pembelian Belum Ditagih', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.2' },
    { accountNumber: '2.2.4', name: 'PPh Ps.4(2) Pembelian', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.2' },
    { accountNumber: '2.2.5', name: 'Hutang PPh 21', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.2' },
    { accountNumber: '2.2.6', name: 'Hutang Gaji Karyawan', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.2' },
    { accountNumber: '2.2.7', name: 'Biaya Masih Harus Dibayar', accountType: L, rootType: RootType.LIABILITY, isGroup: false, parentNumber: '2.2' },

    // 2.3 Hutang Jangka Panjang
    { accountNumber: '2.3', name: 'Hutang Jangka Panjang', accountType: L, rootType: RootType.LIABILITY, isGroup: true, parentNumber: '2' },

    // ═══════════════════════════════════════════
    // 3. MODAL / EKUITAS
    // ═══════════════════════════════════════════
    { accountNumber: '3', name: 'Modal', accountType: E, rootType: RootType.EQUITY, isGroup: true },
    { accountNumber: '3.1', name: 'Equitas Saldo Awal', accountType: E, rootType: RootType.EQUITY, isGroup: false, parentNumber: '3' },
    { accountNumber: '3.2', name: 'Laba Ditahan', accountType: E, rootType: RootType.EQUITY, isGroup: false, parentNumber: '3' },
    { accountNumber: '3.3', name: 'Modal Saham', accountType: E, rootType: RootType.EQUITY, isGroup: false, parentNumber: '3' },
    { accountNumber: '3.4', name: 'Laba Tahun Berjalan', accountType: E, rootType: RootType.EQUITY, isGroup: false, parentNumber: '3' },
    { accountNumber: '3.5', name: 'Prive', accountType: E, rootType: RootType.EQUITY, isGroup: false, parentNumber: '3' },

    // ═══════════════════════════════════════════
    // 4. PENDAPATAN OPERASIONAL
    // ═══════════════════════════════════════════
    { accountNumber: '4', name: 'Pendapatan Operasional', accountType: R, rootType: RootType.REVENUE, isGroup: true },
    { accountNumber: '4.1', name: 'Penjualan', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '4' },
    { accountNumber: '4.2', name: 'Pendapatan Jasa', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '4' },
    { accountNumber: '4.3', name: 'Retur Penjualan', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '4' },
    { accountNumber: '4.4', name: 'Diskon Penjualan', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '4' },

    // ═══════════════════════════════════════════
    // 5. BEBAN POKOK PENJUALAN
    // ═══════════════════════════════════════════
    { accountNumber: '5', name: 'Beban Pokok Penjualan', accountType: X, rootType: RootType.EXPENSE, isGroup: true },
    { accountNumber: '5.1', name: 'Harga Pokok Penjualan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '5' },
    { accountNumber: '5.11', name: 'Selisih Harga Pembelian', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '5' },

    // ═══════════════════════════════════════════
    // 6. BEBAN OPERASIONAL
    // ═══════════════════════════════════════════
    { accountNumber: '6', name: 'Beban Operasional', accountType: X, rootType: RootType.EXPENSE, isGroup: true },
    { accountNumber: '6.1', name: 'Beban Internet', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.2', name: 'Beban Komisi', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.3', name: 'Beban Bensin, Parkir, Tol Kendaraan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.4', name: 'Beban Gaji, Upah & Honorer', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.5', name: 'Beban Bonus, Pesangon & Kompensasi', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.6', name: 'Beban Transportasi Karyawan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.7', name: 'Beban Pemeliharaan Kendaraan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.8', name: 'Beban Tunjangan Kesehatan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.9', name: 'Beban Asuransi Karyawan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.10', name: 'Beban THR', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.11', name: 'Beban Listrik', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.12', name: 'Beban PAM', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.13', name: 'Beban Telekomunikasi', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.14', name: 'Beban Ekspedisi, Pos & Materai', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.15', name: 'Beban Perjalanan Dinas', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.16', name: 'Beban Perlengkapan Kantor', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.17', name: 'Beban Pajak Penghasilan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.18', name: 'Beban Sumbangan Sosial', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.19', name: 'Beban Sewa Gedung', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.20', name: 'Beban Pantry', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.21', name: 'Beban Penyusutan Gedung', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.22', name: 'Beban Penyusutan Kendaraan', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.23', name: 'Beban Penyusutan Mesin', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.24', name: 'Beban Penyusutan Inventaris Kantor', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.25', name: 'Beban Pemeliharaan Mesin', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.26', name: 'Beban Pemeliharaan Gedung', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },
    { accountNumber: '6.27', name: 'Beban Piutang Tak Tertagih', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '6' },

    // ═══════════════════════════════════════════
    // 7. PENDAPATAN DILUAR USAHA
    // ═══════════════════════════════════════════
    { accountNumber: '7', name: 'Pendapatan Diluar Usaha', accountType: R, rootType: RootType.REVENUE, isGroup: true },
    { accountNumber: '7.1', name: 'Pendapatan Bunga Deposito', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '7' },
    { accountNumber: '7.2', name: 'Penjualan Persediaan / Perlengkapan', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '7' },
    { accountNumber: '7.3', name: 'Laba/Rugi Revaluasi Aset', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '7' },
    { accountNumber: '7.4', name: 'Pendapatan Diluar Usaha Lainnya', accountType: R, rootType: RootType.REVENUE, isGroup: false, parentNumber: '7' },

    // ═══════════════════════════════════════════
    // 8. BEBAN DILUAR USAHA
    // ═══════════════════════════════════════════
    { accountNumber: '8', name: 'Beban Diluar Usaha', accountType: X, rootType: RootType.EXPENSE, isGroup: true },
    { accountNumber: '8.1', name: 'Beban Bunga Pinjaman', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
    { accountNumber: '8.2', name: 'Beban Adm. Bank & Buku Cek/Giro', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
    { accountNumber: '8.3', name: 'Pajak Jasa Giro', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
    { accountNumber: '8.4', name: 'Laba/Rugi Terealisasi', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
    { accountNumber: '8.5', name: 'Laba/Rugi Belum Terealisasi', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
    { accountNumber: '8.6', name: 'Laba/Rugi Disposisi Aset', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
    { accountNumber: '8.7', name: 'Beban Diluar Usaha Lainnya', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
    { accountNumber: '8.8', name: 'Pembulatan & Selisih', accountType: X, rootType: RootType.EXPENSE, isGroup: false, parentNumber: '8' },
  ];

  const numberToId: Record<string, string> = {};
  // Groups this run creates, i.e. a new installation (or reset-data).
  const existingNumbers = new Set((await prisma.account.findMany({ select: { accountNumber: true } })).map((a) => a.accountNumber));

  for (const item of coa) {
    const parentId = item.parentNumber ? numberToId[item.parentNumber] : null;
    // Report attributes of the seed pattern (E2-R22), as the account_report_attributes migration
    // backfills them on an existing chart; other accounts inherit.
    const pattern = SEED_REPORT_PATTERN.find((p) => p.accountNumber === item.accountNumber && p.rootType === item.rootType);

    const account = await prisma.account.upsert({
      where: { accountNumber: item.accountNumber },
      // Existing accounts are never touched: tenants may have renamed or
      // re-typed them, and a re-seed must not undo that.
      update: {},
      create: {
        accountNumber: item.accountNumber,
        name: item.name,
        accountType: item.accountType,
        rootType: item.rootType,
        isGroup: item.isGroup,
        parentId: parentId,
        reportGroup: pattern?.reportGroup ?? null,
        cashFlowCategory: pattern?.cashFlowCategory ?? null,
      },
    });

    numberToId[item.accountNumber] = account.id;
    console.log(`- Account: ${account.accountNumber} ${account.name}`);
  }

  // Detail accounts that system-account roles or postings by number point to but
  // that are not in the default chart above (without them stock opname variances,
  // production conversion and EAM vehicle tax postings fail on a fresh install or
  // after reset-data, which re-seeds without replaying the loose SQL migrations
  // that added 5.12 and 6.41). Created only when the number is still free, so an
  // existing tenant account is never renamed. On a new installation the loose SQL has run before this
  // seed and made 5.12 and 6.41 without a parent, because 5 and 6 did not exist yet: they get it here.
  // On a chart that already had the group nothing is changed.
  const systemRoleAccounts = [
    { accountNumber: '5.12', name: 'Biaya Konversi Dibebankan ke Persediaan', parentNumber: '5' },
    { accountNumber: '6.38', name: 'Selisih Persediaan', parentNumber: '6' },
    { accountNumber: '6.39', name: 'Biaya Konversi Produksi', parentNumber: '6' },
    { accountNumber: '6.41', name: 'Beban Pajak & Perizinan Kendaraan', parentNumber: '6' },
  ];
  for (const item of systemRoleAccounts) {
    if (!existingNumbers.has(item.parentNumber)) {
      await prisma.account.updateMany({
        where: { accountNumber: item.accountNumber, parentId: null },
        data: { parentId: numberToId[item.parentNumber] },
      });
    }
    const account =
      (await prisma.account.findUnique({ where: { accountNumber: item.accountNumber } })) ??
      (await prisma.account.create({
        data: {
          accountNumber: item.accountNumber,
          name: item.name,
          accountType: X,
          rootType: RootType.EXPENSE,
          isGroup: false,
          parentId: numberToId[item.parentNumber] ?? null,
        },
      }));
    numberToId[item.accountNumber] = account.id;
  }

  // 4. Seed Service Items
  const serviceItemsData = [
    { code: 'JSG-001', name: 'Jasa Giling Padi', unit: 'Ton', defaultRate: 500000, accountNumber: '4.2' },
    { code: 'JSK-001', name: 'Jasa Kirim', unit: 'Trip', defaultRate: 250000, accountNumber: '4.2' },
  ];

  for (const si of serviceItemsData) {
    const accountId = numberToId[si.accountNumber];
    if (!accountId) {
      console.log(`- Skipped service item ${si.code}: account ${si.accountNumber} not found`);
      continue;
    }
    await prisma.serviceItem.upsert({
      where: { code: si.code },
      update: { name: si.name, unit: si.unit, defaultRate: si.defaultRate, accountId },
      create: {
        code: si.code,
        name: si.name,
        unit: si.unit,
        defaultRate: si.defaultRate,
        accountId,
      },
    });
    console.log(`- Upserted Service Item: ${si.code} ${si.name}`);
  }

  // 5. Seed System Account Mappings
  const systemMappings: { role: string; accountNumber: string; sortOrder: number }[] = [
    { role: 'CASH', accountNumber: '1.1.1', sortOrder: 0 },
    { role: 'CASH', accountNumber: '1.1.2', sortOrder: 1 },
    { role: 'CASH', accountNumber: '1.1.3', sortOrder: 2 },
    { role: 'CASH', accountNumber: '1.1.4', sortOrder: 3 },
    { role: 'CASH', accountNumber: '1.1.5', sortOrder: 4 },
    { role: 'AR', accountNumber: '1.2.1', sortOrder: 0 },
    { role: 'INVENTORY', accountNumber: '1.4.0', sortOrder: 0 },
    { role: 'AP', accountNumber: '2.1.1', sortOrder: 0 },
    { role: 'SALES', accountNumber: '4.1', sortOrder: 0 },
    { role: 'SERVICE_REVENUE', accountNumber: '4.2', sortOrder: 0 },
    { role: 'VENDOR_DEPOSIT', accountNumber: '1.3', sortOrder: 0 },
    { role: 'PROJECT_GUARANTEE', accountNumber: '1.8', sortOrder: 0 },
    { role: 'CUSTOMER_DEPOSIT', accountNumber: '2.1.2', sortOrder: 0 },
    // COGS is mapped below (guarded) to detail account 5.1, not group '5'.
    { role: 'OPENING_EQUITY', accountNumber: '3.1', sortOrder: 0 },
    { role: 'RETAINED_EARNINGS', accountNumber: '3.2', sortOrder: 0 },
    { role: 'CURRENT_PROFIT', accountNumber: '3.4', sortOrder: 0 },
    // Pajak
    { role: 'TAX_INPUT', accountNumber: '1.5.3', sortOrder: 0 },
    { role: 'TAX_OUTPUT', accountNumber: '2.2.1', sortOrder: 0 },
    { role: 'INCOME_TAX_EXPENSE', accountNumber: '6.17', sortOrder: 0 },
    // Diskon
    { role: 'SALES_DISCOUNT', accountNumber: '4.4', sortOrder: 0 },
    { role: 'SALES_RETURN', accountNumber: '4.3', sortOrder: 0 },
    // Pengiriman
    { role: 'SHIPPING_EXPENSE', accountNumber: '6.14', sortOrder: 0 },
    // Aset Tetap & Depresiasi
    { role: 'FIXED_ASSET', accountNumber: '1.6.1', sortOrder: 0 },
    { role: 'FIXED_ASSET', accountNumber: '1.6.2', sortOrder: 1 },
    { role: 'FIXED_ASSET', accountNumber: '1.6.3', sortOrder: 2 },
    { role: 'FIXED_ASSET', accountNumber: '1.6.4', sortOrder: 3 },
    { role: 'FIXED_ASSET', accountNumber: '1.6.5', sortOrder: 4 },
    { role: 'ACCUM_DEPRECIATION', accountNumber: '1.7.1', sortOrder: 0 },
    { role: 'ACCUM_DEPRECIATION', accountNumber: '1.7.2', sortOrder: 1 },
    { role: 'ACCUM_DEPRECIATION', accountNumber: '1.7.3', sortOrder: 2 },
    { role: 'ACCUM_DEPRECIATION', accountNumber: '1.7.4', sortOrder: 3 },
    { role: 'DEPRECIATION_EXPENSE', accountNumber: '6.21', sortOrder: 0 },
    { role: 'DEPRECIATION_EXPENSE', accountNumber: '6.22', sortOrder: 1 },
    { role: 'DEPRECIATION_EXPENSE', accountNumber: '6.23', sortOrder: 2 },
    { role: 'DEPRECIATION_EXPENSE', accountNumber: '6.24', sortOrder: 3 },
    // Biaya Bank & Bunga
    { role: 'BANK_CHARGE', accountNumber: '8.2', sortOrder: 0 },
    { role: 'INTEREST_EXPENSE', accountNumber: '8.1', sortOrder: 0 },
    { role: 'INTEREST_INCOME', accountNumber: '7.1', sortOrder: 0 },
    // Selisih Kurs
    { role: 'FX_GAIN_LOSS', accountNumber: '8.4', sortOrder: 0 },
    { role: 'FX_UNREALIZED', accountNumber: '8.5', sortOrder: 0 },
    // Piutang Tak Tertagih
    { role: 'BAD_DEBT_EXPENSE', accountNumber: '6.27', sortOrder: 0 },
    { role: 'ALLOWANCE_DOUBTFUL', accountNumber: '1.2.5', sortOrder: 0 },
    // Akrual & Dibayar Dimuka
    { role: 'PREPAID_EXPENSE', accountNumber: '1.5.1', sortOrder: 0 },
    { role: 'PREPAID_EXPENSE', accountNumber: '1.5.2', sortOrder: 1 },
    { role: 'ACCRUED_EXPENSE', accountNumber: '2.2.7', sortOrder: 0 },
    // Ekuitas tambahan
    { role: 'OWNER_DRAWING', accountNumber: '3.5', sortOrder: 0 },
    // Pendapatan & Beban Lain-lain
    { role: 'OTHER_INCOME', accountNumber: '7.4', sortOrder: 0 },
    { role: 'OTHER_EXPENSE', accountNumber: '8.7', sortOrder: 0 },
    // Biaya Konversi Produksi
    { role: 'PRODUCTION_CONVERSION', accountNumber: '5.12', sortOrder: 0 },
    // Selisih Persediaan
    { role: 'INVENTORY_VARIANCE', accountNumber: '6.38', sortOrder: 0 },
    // Pembulatan
    { role: 'ROUNDING_ACCOUNT', accountNumber: '8.8', sortOrder: 0 },
  ];

  for (const mapping of systemMappings) {
    const accountId = numberToId[mapping.accountNumber];
    if (!accountId) {
      console.log(`- Skipped system mapping ${mapping.role}: account ${mapping.accountNumber} not found`);
      continue;
    }
    // The upsert key is (role, accountId): changing a seeded account would add a second mapping
    // for a single-account role. PRODUCTION_CONVERSION used to be seeded to 6.39, which posting
    // never read, so a leftover row there is dropped before the 5.12 mapping is written.
    if (mapping.role === 'PRODUCTION_CONVERSION') {
      await prisma.systemAccountMapping.deleteMany({ where: { role: mapping.role, accountId: { not: accountId } } });
    }
    // ACCRUED_EXPENSE moved from 2.2.6 (payroll payable) to 2.2.7; see seedAccruedExpense.ts.
    if (mapping.role === 'ACCRUED_EXPENSE' && !(await shouldSeedAccruedExpense(prisma, accountId))) {
      continue;
    }
    await prisma.systemAccountMapping.upsert({
      where: {
        role_accountId: { role: mapping.role, accountId },
      },
      update: { sortOrder: mapping.sortOrder },
      create: {
        role: mapping.role,
        accountId,
        sortOrder: mapping.sortOrder,
      },
    });
  }
  console.log(`- Seeded ${systemMappings.length} system account mappings`);

  // Purchase flow roles (STT/BPB accrual and STT-vs-PI price variance). Without
  // them goods receipts cannot be posted. Mapped only when the role has no
  // mapping yet, so tenants that already use their own accounts keep them.
  const purchaseRoleDefaults = [
    { role: 'ACCRUED_PAYABLE', accountNumber: '2.2.3' },
    { role: 'PURCHASE_PRICE_VARIANCE', accountNumber: '5.11' },
    // Fresh installs post COGS to a detail account; tenants that already map
    // COGS (historically group '5') are left untouched.
    { role: 'COGS', accountNumber: '5.1' },
  ];
  for (const { role, accountNumber } of purchaseRoleDefaults) {
    const accountId = numberToId[accountNumber];
    if (!accountId) {
      console.log(`- Skipped system mapping ${role}: account ${accountNumber} not found`);
      continue;
    }
    const existing = await prisma.systemAccountMapping.count({ where: { role } });
    if (existing > 0) {
      console.log(`- Kept existing system mapping ${role}`);
      continue;
    }
    await prisma.systemAccountMapping.create({ data: { role, accountId, sortOrder: 0 } });
    console.log(`- Mapped system account ${role} -> ${accountNumber}`);
  }

  // Asset disposal gain/loss (E8-R3); a tenant's own mapping or own 8.6 is left alone.
  if (await seedAssetDisposalMapping(prisma)) {
    console.log('- Mapped system account ASSET_DISPOSAL_GAIN_LOSS -> 8.6');
  }

  // Accounts and roles of step 12 (accrual, free goods, count loss, production variance, reimbursements).
  for (const line of await seedStep12Accounts(prisma)) console.log(`- Mapped system account ${line}`);

  // Pengajuan Pembayaran: "Uang Muka Karyawan" (EMPLOYEE_ADVANCE) — debited
  // when a cash advance / travel request is paid. Same guards as above: the
  // account is created only when 1.5.6 is free, mapped only when the role is
  // still unmapped and the account really is the employee-advance account.
  const advanceAccount =
    (await prisma.account.findUnique({ where: { accountNumber: '1.5.6' } })) ??
    (await prisma.account.create({
      data: {
        accountNumber: '1.5.6',
        name: 'Uang Muka Karyawan',
        accountType: A,
        rootType: RootType.ASSET,
        isGroup: false,
        parentId: numberToId['1.5'] ?? null,
        description: 'Uang muka operasional / perjalanan dinas yang dibayarkan ke karyawan dan wajib dipertanggungjawabkan.',
      },
    }));
  if (
    advanceAccount.name === 'Uang Muka Karyawan' &&
    !advanceAccount.isGroup &&
    (await prisma.systemAccountMapping.count({ where: { role: 'EMPLOYEE_ADVANCE' } })) === 0
  ) {
    await prisma.systemAccountMapping.create({ data: { role: 'EMPLOYEE_ADVANCE', accountId: advanceAccount.id, sortOrder: 0 } });
    console.log('- Mapped system account EMPLOYEE_ADVANCE -> 1.5.6');
  }

  // Default payment request types — only into an empty table, so types a
  // tenant deleted on purpose never come back (the loose SQL migration
  // 2026100700000_payment_requests.sql applies the same rule).
  if ((await prisma.paymentRequestType.count()) === 0) {
    await prisma.paymentRequestType.createMany({ data: DEFAULT_PAYMENT_REQUEST_TYPES.map((t) => ({ ...t })) });
    console.log(`- Seeded ${DEFAULT_PAYMENT_REQUEST_TYPES.length} payment request types`);
  }

  // 6. Seed Company Settings
  // A new installation accrues unbilled deliveries from the first month of its first year; on a database that
  // already has notes the start is set by the delivery cost transition.
  const firstYear = await prisma.fiscalYear.findFirst({ orderBy: { startDate: 'asc' }, select: { startDate: true } });
  const isNewBook = (await prisma.deliveryOrder.count()) === 0;
  await prisma.companySettings.upsert({
    where: { slug: 'default' },
    update: {},
    create: {
      slug: 'default',
      // Empty until the admin fills it in Settings; pre-auth pages hide the
      // workspace chip while it is blank. Existing tenants keep theirs (update: {}).
      companyName: '',
      address: '',
      phone: '',
      email: '',
      taxId: '',
      defaultCurrency: 'IDR',
      deliveryAccrualFrom: isNewBook && firstYear ? firstYear.startDate : null,
    },
  });
  console.log('- Created default Company Settings');

  // Seed sample Machine (OEE tracking). Kapasitas ideal kg/jam.
  await prisma.machine.upsert({
    where: { code: 'MESIN-01' },
    update: {},
    create: {
      code: 'MESIN-01',
      name: 'Mesin Produksi 1',
      idealRatePerHour: 1000,
      unit: 'kg',
    },
  });
  console.log('- Machine: MESIN-01 (Mesin Produksi 1)');

  // Default GA asset categories (Aset & Pemeliharaan). Codes match
  // CATEGORY_PREFIX in routes/ga/assets.ts and the categoryKind resolver
  // (services/gaCategoryKind.ts). Created only when the code is free;
  // existing categories are never renamed (update: {}).
  const gaAssetCategories = [
    { code: 'KENDARAAN', name: 'Kendaraan' },
    { code: 'BANGUNAN', name: 'Bangunan / Gedung' },
    { code: 'GUDANG', name: 'Gudang' },
    { code: 'EQUIPMENT', name: 'Peralatan' },
    { code: 'MESIN_PRODUKSI', name: 'Mesin Produksi' },
    { code: 'IT_EQUIPMENT', name: 'Perangkat IT' },
    { code: 'FURNITURE', name: 'Furnitur' },
    { code: 'TANAH', name: 'Tanah' },
  ];
  for (const category of gaAssetCategories) {
    await prisma.gaAssetCategory.upsert({
      where: { code: category.code },
      update: {},
      create: category,
    });
  }
  console.log(`- GA asset categories: ${gaAssetCategories.length} defaults ensured`);

  // 6. Seed Vendors & Customers (only if no parties exist yet)
  const partyCount = await prisma.party.count();
  if (partyCount === 0) {
    const vendors: { name: string; phone: string | null }[] = [
      // Kosong: tenant mengisi vendor sendiri.
    ];

    const customers: { name: string }[] = [
      // Kosong: tenant mengisi customer sendiri.
    ];

    for (const v of vendors) {
      await prisma.party.create({
        data: { name: v.name, partyType: PartyType.Supplier, phone: v.phone },
      });
    }
    console.log(`- Seeded ${vendors.length} vendors`);

    for (const c of customers) {
      await prisma.party.create({
        data: { name: c.name, partyType: PartyType.Customer },
      });
    }
    console.log(`- Seeded ${customers.length} customers`);
  } else {
    console.log(`- Skipped party seeding (${partyCount} parties already exist)`);
  }

  console.log('Seeding completed.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
