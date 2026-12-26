// Messages for input the GA routes refuse (14.65): they name the field as the screen does and say what is
// wrong with it, instead of zod's English text ("Too big: expected number to be <=2100") or a duplicate
// error without the field. Labels and patterns have their English in i18n/messages/eam.ts.
import type { Response } from 'express';
import { z } from 'zod';
import { handleRouteError } from '../../utils/errors';
import { validateBody } from '../../utils/validate';

/** Field name -> label on the screen. A key that means different things per form has a neutral label here. */
const LABELS: Readonly<Record<string, string>> = {
  accountId: 'Akun beban', accuracy: 'Akurasi', acquisitionCost: 'Nilai perolehan', acquisitionDate: 'Tanggal perolehan',
  actualCost: 'Biaya aktual', alamatLengkap: 'Alamat lengkap', amount: 'Biaya', arah: 'Arah sewa', assetId: 'Aset',
  assignedToId: 'Teknisi', bengkel: 'Bengkel', biaya: 'Biaya', branchId: 'Cabang', brand: 'Merek', categoryId: 'Kategori',
  certificateNumber: 'No. sertifikat', certificateType: 'Jenis sertifikat', checklist: 'Checklist', classLabel: 'Kelas', code: 'Kode',
  component: 'Komponen', costCenterId: 'Cost center', coverageValue: 'Nilai pertanggungan', creditAccountId: 'Sumber dana',
  defaultCalibrator: 'Lembaga kalibrator default', description: 'Deskripsi', deskripsi: 'Deskripsi', deviasi: 'Deviasi',
  documentId: 'Dokumen', driverName: 'Driver', dueAt: 'Tenggat', dueDate: 'Jatuh tempo', effectiveDate: 'Tanggal berlaku',
  endDate: 'Tanggal berakhir', estimatedAmount: 'Estimasi biaya', estimatedCost: 'Estimasi biaya', expiryDate: 'Tanggal kedaluwarsa',
  externalCost: 'Biaya eksternal', externalVendor: 'Supplier eksternal', fromLocationId: 'Lokasi asal', fuelLevel: 'Level BBM', hasil: 'Hasil',
  installedAt: 'Tanggal pasang', installedOdometer: 'Odometer pasang', insuranceClaimNo: 'No. klaim asuransi',
  intervalDays: 'Interval (hari)', intervalHours: 'Interval (jam)', intervalKm: 'Interval (km)', intervalMonths: 'Interval kalibrasi (bulan)',
  inventoryItemId: 'Item', inspectorName: 'Inspektor', issuedBy: 'Penerbit', issuedNumber: 'Nomor dokumen', itemId: 'Item',
  itemName: 'Nama item', items: 'Daftar item', jenis: 'Jenis', jenisBBM: 'Jenis BBM', jenisService: 'Jenis service',
  jumlahLantai: 'Jumlah lantai', kapasitasTangki: 'Kapasitas tangki', kecamatan: 'Kecamatan', kelurahan: 'Kelurahan', kodePos: 'Kode pos',
  kontak: 'Kontak', kota: 'Kota / kabupaten', laborCost: 'Biaya jasa', laborHours: 'Jam kerja', lembaga: 'Lembaga kalibrasi',
  liters: 'Liter BBM', location: 'Lokasi', locationId: 'Lokasi', luasBangunan: 'Luas bangunan', luasTanah: 'Luas tanah',
  machineTarget: 'Mesin tujuan', maxCapacity: 'Kapasitas maks', minStock: 'Stok minimum', mode: 'Cara kalibrasi', model: 'Model / tipe',
  name: 'Nama', nextOdometerDue: 'Target odometer berikutnya', nilaiSewa: 'Nilai sewa', njopBangunan: 'NJOP bangunan',
  njopTanah: 'NJOP tanah', noMesin: 'No. mesin', noPlat: 'No. plat', noRangka: 'No. rangka', noSertifikat: 'No. sertifikat',
  notes: 'Catatan', odometer: 'Odometer', odometerSaatBeli: 'Odometer saat beli', odometerTerakhir: 'Odometer terakhir',
  overallResult: 'Hasil keseluruhan', ownership: 'Kepemilikan', paidAt: 'Tanggal bayar', periode: 'Periode bayar', periodYear: 'Tahun periode',
  pihak: 'Nama pihak', poNumber: 'No. PO', policyNumber: 'No. polis', position: 'Posisi roda', premium: 'Premi', pricePerLiter: 'Harga per liter',
  priority: 'Prioritas', provider: 'Penyedia asuransi', provinsi: 'Provinsi', quantity: 'Jumlah', rangeTested: 'Rentang diuji',
  reason: 'Alasan', receivedQty: 'Jumlah diterima', referenceNo: 'No. referensi', resolution: 'Penyelesaian', serialNumber: 'No. seri',
  severity: 'Tingkat keparahan', size: 'Ukuran', sku: 'SKU', spbu: 'SPBU', startDate: 'Tanggal mulai', status: 'Status',
  tahunBangun: 'Tahun bangun', tahunProduksi: 'Tahun produksi', tahunRenovasi: 'Tahun renovasi', tanggal: 'Tanggal',
  tanggalAkhir: 'Tanggal akhir', tanggalMulai: 'Tanggal mulai', tipe: 'Tipe', title: 'Judul', toLocationId: 'Lokasi tujuan',
  totalCost: 'Total biaya', type: 'Jenis', typeId: 'Tipe dokumen', unit: 'Satuan', unitCost: 'Harga satuan', unitPrice: 'Harga satuan',
  uom: 'Satuan', urgensi: 'Urgensi', validUntil: 'Berlaku s/d', vendorName: 'Supplier', volume: 'Volume', warna: 'Warna',
};

/** The labels, for the test that each has an English text. */
export const GA_FIELD_LABELS: readonly string[] = [...new Set(Object.values(LABELS))];

/** The most specific named field on the issue's path; list positions and unknown keys fall back to the key itself. */
function labelOf(path: readonly PropertyKey[]): string {
  const keys = path.filter((key): key is string => typeof key === 'string');
  const known = [...keys].reverse().find((key) => LABELS[key]);
  return known ? LABELS[known] : keys.at(-1) ?? 'Data';
}

/** zod's own messages; a message written in a schema never starts like this. */
const ZOD_DEFAULT = /^(Invalid|Too (big|small)|Unrecognized)\b/;

const num = (value: number | bigint): string => value.toLocaleString('id-ID', { useGrouping: Math.abs(Number(value)) >= 10_000 });

function limitMessage(label: string, issue: z.core.$ZodIssueTooBig | z.core.$ZodIssueTooSmall): string {
  if (issue.code === 'too_big') {
    return issue.origin === 'string' ? `Kolom ${label} maksimal ${num(issue.maximum)} karakter.` : `Kolom ${label} maksimal ${num(issue.maximum)}.`;
  }
  if (issue.origin !== 'number') return `Kolom ${label} wajib diisi.`; // an empty text or list
  if (issue.inclusive === false) return `Kolom ${label} harus lebih dari ${num(issue.minimum)}.`;
  return Number(issue.minimum) === 0 ? `Kolom ${label} tidak boleh negatif.` : `Kolom ${label} minimal ${num(issue.minimum)}.`;
}

export function gaIssueMessage(issue: z.core.$ZodIssue): string {
  if (!ZOD_DEFAULT.test(issue.message)) return issue.message;
  const label = labelOf(issue.path);
  if (issue.code === 'too_big' || issue.code === 'too_small') return limitMessage(label, issue);
  if (issue.code === 'invalid_value') return `Kolom ${label}: pilihannya tidak dikenal.`;
  if (issue.code === 'invalid_type') {
    if (/received (undefined|null)$/.test(issue.message)) return `Kolom ${label} wajib diisi.`;
    if (issue.expected === 'int') return `Kolom ${label} harus bilangan bulat.`;
    if (issue.expected === 'number') return `Kolom ${label} harus berupa angka.`;
  }
  return `Kolom ${label} tidak valid.`;
}

/** validateBody with messages that name the field. */
export const validateGaBody = <T>(schema: z.ZodSchema<T>, body: unknown, res: Response): T | null =>
  validateBody(schema, body, res, gaIssueMessage);

/** Unique values a person types; another duplicate (a number made by the server) keeps the general answer. */
const TYPED_UNIQUE: Readonly<Record<string, string>> = { code: 'code', sku: 'sku', no_plat: 'noPlat', noPlat: 'noPlat' };

/** The column of a unique violation: `meta.target` or, from the pg driver adapter, the constraint's fields. */
function duplicateField(error: unknown): string | undefined {
  type Meta = { target?: unknown; driverAdapterError?: { cause?: { constraint?: { fields?: unknown } } } };
  const e = error as { code?: unknown; meta?: Meta } | null | undefined;
  if (e?.code !== 'P2002') return undefined;
  const fields = e.meta?.driverAdapterError?.cause?.constraint?.fields ?? e.meta?.target;
  if (!Array.isArray(fields) || fields.length !== 1) return undefined;
  return TYPED_UNIQUE[String(fields[0]).replaceAll('"', '')];
}

/** handleRouteError that names the field of a code, SKU or plate number that is already used. */
export function handleGaError(res: Response, error: unknown, context: string, fallbackMsg: string) {
  const field = duplicateField(error);
  if (field) return res.status(400).json({ error: `${LABELS[field]} ini sudah dipakai. Isi yang lain.` });
  return handleRouteError(res, error, context, fallbackMsg);
}
