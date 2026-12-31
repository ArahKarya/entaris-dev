// What happens to the arguments of a tool besides being sent (plan step 13 §2.6): `kosongkan` is the
// only way to clear a field, because models fill unused arguments with null; empty values and names the
// tool does not know are never a refusal by themselves, but the answer says so (`argumen_diabaikan`).

import { createHash } from 'node:crypto';
import { NOT_OFFERED, OPEN_FIELDS } from '../ai/paramDifferences';
import type { ToolDef, ToolParam } from '../ai/types';

export const CLEAR_ARG = 'kosongkan';
/** Arguments of the MCP layer itself; they are known to every tool. */
export const LAYER_ARGS: ReadonlySet<string> = new Set(['idempotencyKey', 'sudahDicek', 'menggantikan', 'memangKembar']);
const MAX_IGNORED = 20;
const MAX_NAME = 60;

type ToolArgs = Pick<ToolDef, 'name' | 'params'>;
type Args = Record<string, unknown>;

export const isEmptyArg = (v: unknown): boolean => v === undefined || v === null || v === '';
const isPlainObject = (v: unknown): v is Args => !!v && typeof v === 'object' && !Array.isArray(v);

/** Names people read for the params `kosongkan` may clear (every `nullable` param has one). */
export const CLEARED_LABELS: Readonly<Record<string, string>> = {
  accountId: 'akun', acquisitionCost: 'nilai perolehan', acquisitionDate: 'tanggal perolehan', actualCost: 'biaya aktual', address: 'alamat',
  amount: 'nominal', assetId: 'aset EAM', bengkel: 'bengkel', biaya: 'biaya', cashFlowCategory: 'kategori arus kas', category: 'kategori', closingBalance: 'saldo akhir',
  costAccountId: 'akun biaya', costCenterId: 'cost center', coverageValue: 'nilai pertanggungan', deviasi: 'deviasi', dayOfMonth: 'tanggal bulanan', defaultExpenseAccountId: 'akun biaya bawaan',
  description: 'keterangan', documentId: 'dokumen', driverName: 'nama sopir', dueDate: 'jatuh tempo', effectiveDate: 'tanggal berlaku', email: 'email', endDate: 'tanggal akhir',
  estimatedCost: 'perkiraan biaya', expiryDate: 'tanggal kedaluwarsa', gaAssetId: 'aset EAM', idealRatePerHour: 'kapasitas ideal', installedOdometer: 'odometer pemasangan',
  insuranceClaimNo: 'nomor klaim asuransi', intervalDays: 'interval hari', intervalHours: 'interval jam', intervalKm: 'interval km', issuedBy: 'penerbit',
  issuedNumber: 'nomor dokumen', itemId: 'barang',
  kontak: 'kontak', location: 'lokasi', model: 'model', nomorMobil: 'nomor mobil', notes: 'catatan', odometer: 'odometer', openingBalance: 'saldo awal',
  paidAt: 'tanggal bayar', phone: 'telepon', picUserId: 'PIC', poNumber: 'nomor PO', policyNumber: 'nomor polis', premium: 'premi',
  rangeTested: 'rentang uji', recipientName: 'nama penerima', reorderCycleDays: 'siklus order', reorderSnoozedUntil: 'jeda radar', reportGroup: 'kelompok laporan',
  salesOwnerId: 'PIC sales', serialNumber: 'nomor seri', size: 'ukuran', sourceNote: 'catatan sumber', statementDate: 'tanggal mutasi', statementDesc: 'keterangan mutasi', taxId: 'NPWP', terms: 'syarat pembayaran',
  vendorName: 'nama Supplier', warehouseId: 'gudang', workOrderId: 'work order',
  consignmentOwnerId: 'pemilik titipan', defaultVatPct: 'tarif PPN bawaan', deliveryAccrualFrom: 'mulai akrual pendapatan', isLandOrBuilding: 'tanda tanah atau bangunan',
  pkpSince: 'PKP sejak', pkpUntil: 'PKP sampai', purchaseMonthDepreciationFrom: 'mulai penyusutan dari bulan perolehan', sharedVatCreditPct: 'bagian PPN Masukan yang dikreditkan',
  vatStatus: 'status PPN',
};

/** Names agents tend to use for a param that is called something else. */
const OTHER_NAMES: Readonly<Record<string, string>> = {
  customerid: 'partyId', supplierid: 'partyId', vendorid: 'partyId', keterangan: 'description', tanggal: 'date', jumlah: 'quantity', harga: 'rate',
};

export const clearableParams = (tool: Pick<ToolDef, 'params'>): string[] => (tool.params ?? []).filter((p) => p.nullable).map((p) => p.name);

/** Params this call clears. Empty for a tool that offers none, where `kosongkan` is a name like any other. */
export function clearedParams(tool: Pick<ToolDef, 'params'>, args: Args): string[] {
  const wanted = args[CLEAR_ARG];
  return Array.isArray(wanted) ? clearableParams(tool).filter((name) => wanted.includes(name)) : [];
}

/** Why `kosongkan` cannot be carried out as asked: then nothing runs, so nobody reads "cleared" where nothing was. */
export function clearIssues(tool: Pick<ToolDef, 'params'>, args: Args): string[] {
  const allowed = clearableParams(tool);
  const wanted = args[CLEAR_ARG];
  if (!allowed.length || isEmptyArg(wanted)) return [];
  if (!Array.isArray(wanted) || wanted.some((n) => typeof n !== 'string')) return [`${CLEAR_ARG} harus berupa daftar nama argumen, mis. ["${allowed[0]}"]`];
  const names = wanted as string[];
  return [
    ...names.filter((n) => !allowed.includes(n)).slice(0, MAX_IGNORED).map((n) => `${CLEAR_ARG}: '${n.slice(0, MAX_NAME)}' tidak bisa dikosongkan di tool ini (yang bisa: ${allowed.join(', ')})`),
    ...names.filter((n) => allowed.includes(n) && !isEmptyArg(args[n])).slice(0, MAX_IGNORED).map((n) => `${CLEAR_ARG}: '${n}' diisi sekaligus dikosongkan`),
  ];
}

export interface IgnoredArg { nama: string; keterangan: string }

const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_v, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length];
}

/** The param the agent most likely meant, among those it did not fill. */
function likelyName(name: string, candidates: readonly string[]): string | undefined {
  const n = plain(name.slice(0, MAX_NAME));
  const exact = candidates.find((c) => plain(c) === n || plain(CLEARED_LABELS[c] ?? '') === n || OTHER_NAMES[n] === c);
  if (exact || n.length < 4) return exact;
  const part = candidates.find((c) => plain(c).length >= 4 && (plain(c).includes(n) || n.includes(plain(c))));
  if (part) return part;
  const [best] = candidates.map((c) => ({ c, d: distance(n, plain(c)) })).sort((x, y) => x.d - y.d);
  return best && best.d <= Math.ceil(n.length / 4) ? best.c : undefined;
}

/** Stops at MAX_IGNORED names: looking for the param that was meant is the costly part, and the caller decides how many keys there are. */
function unknownIn(tool: ToolArgs, params: readonly ToolParam[], value: Args, prefix: string, found: Map<string, IgnoredArg>): void {
  for (const [key, v] of Object.entries(value)) {
    if (found.size >= MAX_IGNORED) return;
    const param = params.find((p) => p.name === key);
    if (!param) {
      const path = `${prefix}${key.slice(0, MAX_NAME)}`;
      if (found.has(path)) continue;
      const likely = likelyName(key, params.map((p) => p.name).filter((n) => isEmptyArg(value[n])));
      found.set(path, { nama: path, keterangan: likely ? `Tidak dikenal tool ini. Mungkin maksudnya ${likely}.` : `Tidak dikenal tool ini. Nama yang benar ada di dokumen_tool(name="${tool.name}").` });
    } else if (param.fields?.length && !prefix && !Object.hasOwn(OPEN_FIELDS, `${tool.name}.${key}`)) {
      for (const inner of Array.isArray(v) ? v : [v]) if (isPlainObject(inner)) unknownIn(tool, param.fields, inner, `${key}${Array.isArray(v) ? '[]' : ''}.`, found);
    }
  }
}

/** Names in `args`, and in the rows and objects one level down, that the tool does not know. */
export function unknownArgs(tool: ToolArgs, args: Args): IgnoredArg[] {
  if (!tool.params) return [];
  const known = Object.fromEntries(Object.entries(args).filter(([k]) =>
    !LAYER_ARGS.has(k) && !Object.hasOwn(NOT_OFFERED, `${tool.name}.${k}`) && !(k === CLEAR_ARG && clearableParams(tool).length)));
  const found = new Map<string, IgnoredArg>();
  unknownIn(tool, tool.params, known, '', found);
  return [...found.values()];
}

/** Everything in a call that did not do what the agent may think: unknown names and, for a write, empty values. */
export function ignoredArgs(tool: ToolArgs & Pick<ToolDef, 'risk'>, args: Args, unknown: IgnoredArg[] = unknownArgs(tool, args)): IgnoredArg[] {
  const cleared = clearedParams(tool, args);
  const empty = tool.risk === 'read' ? [] : (tool.params ?? []).filter((p) => p.name in args && isEmptyArg(args[p.name]) && !cleared.includes(p.name));
  return [
    ...unknown,
    ...empty.map((p) => ({ nama: p.name, keterangan: `Kosong, jadi tidak dikirim.${p.nullable ? ` Untuk mengosongkan isinya: ${CLEAR_ARG}: ["${p.name}"].` : ''}` })),
  ].slice(0, MAX_IGNORED);
}

const shapeOf = (params: readonly ToolParam[] = []): unknown[] =>
  params.map((p) => [p.name, p.in, p.type, p.required, !!p.nullable, p.enum ?? null, shapeOf(p.fields)]);

/** Fingerprint of where a tool sends its arguments and what it accepts; texts do not count. */
export const toolShape = (tool: Pick<ToolDef, 'handler' | 'params'>): string =>
  createHash('sha256').update(JSON.stringify([tool.handler, shapeOf(tool.params)])).digest('hex').slice(0, 32);
