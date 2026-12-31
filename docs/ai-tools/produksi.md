# Toolset: Produksi (`produksi`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

28 tool (read 13, write 9, critical 6)

## Tujuan

Toolset **produksi** memberi AIRA akses ke proses produksi pabrik: input produksi (selalu berupa DRAFT dahulu), posting menjadi Data Produksi (production run) yang menggerakkan stok/HPP rata-rata/jurnal, ubah dan pembatalan run, master mesin, proses, dan standar biaya konversi, serta dasbor produksi (yield, OEE). Tool baca otomatis; membuat/ubah/buang draft berstatus Draft (tidak berefek ke stok/jurnal); memposting, mengedit, atau membatalkan run adalah `critical`.

## ALUR BISNIS

### Alur bisnis

```
Input produksi (formulir)
   | POST /production-runs               -> prod_draft_create
   v
DRAFT  DPR-YYYYMM-NNNN  status Draft     (tanpa efek stok/GL/WAC/COGS/laporan/OEE)
   | PUT /drafts/:id  (ubah)             -> prod_draft_update
   | DELETE /drafts/:id (buang)          -> prod_draft_delete  (status Discarded)
   | POST /drafts/:id/post               -> prod_draft_post
   |
   |-- role dengan capability approval.bypass (Admin) -> 201: run dibuat langsung, draft Posted (+ postedRunId, postedRunNumber)
   '-- role lain -> 202: ApprovalRequest "ProductionRun", draft PendingApproval, manajer/Admin dinotifikasi
          | disetujui -> run dibuat + draft Posted
          | ditolak / minta revisi -> draft kembali Draft + lastError
   v
DATA PRODUKSI (ProductionRun, nomor run) -> prod_run_list / prod_run_get
   | PUT /production-runs/:id  (edit run yang sudah diposting) -> prod_run_update (non-bypass: ApprovalRequest "ProductionRunEdit")
   | PUT /production-runs/:id/cancel (butuh doc.cancel)       -> prod_run_cancel
```

Status draft: `Draft`, `PendingApproval`, `Posted`, `Discarded` (yang terakhir tidak tampil di daftar). Hanya draft berstatus `Draft` yang bisa diubah/dibuang/diposting. Status run: aktif atau `isCancelled`.

Siapa yang boleh mengubah/membuang/memposting draft: **pembuat draft** atau pemegang capability `approval.bypass`. Draft dari jadwal (AIRA Otomatis) hanya bisa dikelola jadwal yang tokennya dibuat orang yang sama, selain itu 409 `SCHEDULE_OTHER_MAKER`. Siapa pun yang punya izin `production` dapat MELIHAT semua draft.

Pada saat simpan draft sistem hanya menghitung `warnings` (mis. stok input kurang); cek stok keras baru terjadi saat posting. Bila posting gagal (mis. stok tidak cukup), draft tetap `Draft` dan alasannya disimpan di `lastError`. Klaim draft atomik (`updateMany where status Draft`), jadi dua posting bersamaan tidak akan menghasilkan dua run.

Master pendukung: `Machine` (kapasitas ideal per jam untuk OEE), `ProductionProcess` (proses yang dilalui, untuk penelusuran), `ProductionCostStandard` (komponen biaya konversi). GET master terbuka untuk semua pengguna login; tulis butuh izin `edit` modul `production`.

Mengubah master: `mach_create` / `mach_update` / `mach_delete`, `prod_proc_create` / `prod_proc_update` / `prod_proc_delete`, `prod_cost_create` / `prod_cost_update` / `prod_cost_delete`. Tarif standar biaya menentukan HPP produksi berikutnya, jadi membuat dan mengubahnya butuh `production.cost_adhoc` (bawaannya hanya Admin); run lama tidak berubah.

### Aturan posting

Saat sebuah run diposting (langsung oleh Admin, atau setelah disetujui):

1. **Input**: stok bahan keluar (SM `Out` per baris input) di gudang run, dinilai dari **buku nilai persediaan** (bagian nilai sebanding qty; baris yang menghabiskan stok membawa sisa nilainya). Batch sumber boleh dipilih (`sourceMovementId`), tetapi hanya untuk penelusuran qty: biaya batch tidak menentukan nilai, dan `batchUnitCost` diabaikan (jangan dikirim). Batch harus berada di **gudang produksi** (`PRODUCTION_BATCH_WAREHOUSE`; mengubah tetap boleh memakai batch yang sudah dipakai run itu) dan sisanya harus cukup untuk semua baris yang memakainya, dijumlah (`PRODUCTION_BATCH_QTY_INSUFFICIENT`; sisa = `inv_item_batches`, pada ubah dihitung setelah pemakaian run itu sendiri dibalik). `batch_unit_cost` baris menyimpan biaya buku nilai yang dipakai.
2. **Output**: stok produk masuk (SM `In`) sebesar nilai barisnya dan rata-rata item output mengikuti nilai buku. Output **utama** dan **produk samping** (`isByProduct=true`) sama-sama masuk stok; produk samping NRV 0 ikut menurunkan rata-rata (mis. sekam 500 kg senilai 100.000 + 1.000 kg NRV 0 -> rata-rata 66,666667).
3. **HPP terbebani per kg output utama**:
   `(nilai bahan input + biaya sisi input + biaya sisi output - nilai produk samping) / qty output utama`, dengan nilai bahan = nilai yang benar-benar keluar dari buku nilai.
   - Nilai produk samping = qty x NRV (`unitPrice` produk samping **wajib** diisi, >= 0).
   - NRV produk samping di atas total biaya (bahan + konversi) ditolak 400 `PRODUCTION_NRV_ABOVE_COST` (untuk barang milik Customer pakai `consignmentOwnerId`).
   - `hppOverride` (>= 0) menetapkan HPP per kg secara manual, **paling tinggi sebesar HPP hitungan**; di atasnya 400 `PRODUCTION_HPP_ABOVE_COST`.
   - `unitPrice` output utama opsional: bila kosong diisi HPP terhitung. Harga yang diketik boleh membagi biaya tidak rata antarhasil utama, tetapi **total nilainya tidak boleh melebihi biaya dikurangi NRV produk samping** (400 `PRODUCTION_PRICE_ABOVE_COST`). Selisih setengah sen per satuan dianggap pembulatan.
   - HPP manual atau harga output utama yang diketik wajib `hppOverrideReason` (minimal 10 karakter; 400 `PRODUCTION_HPP_REASON_REQUIRED`) dan capability `production.hpp_override` (bawaan Admin) pada pengguna yang menyimpan draft, mengajukan, memposting, atau **menyetujui** (403 `PRODUCTION_HPP_OVERRIDE_FORBIDDEN`). Run seperti ini ditandai `hppManualOverride`. Hasil utama yang dinilai di bawah HPP hitungan selalu menunggu persetujuan (202), juga dari pemegang `approval.bypass`, kecuali ia sendiri penyetujunya (Super Admin, atau peran di aturan `ProductionRunHpp`). Penyetuju membaca selisih rupiahnya. Hanya ubah yang tidak mengubah nilai run sama sekali (tanggal, gudang, input, output, biaya, HPP manual dan harga persis seperti tersimpan) dan mengirim alasan tersimpan atau kosong yang tidak dicek ulang; ubah lain atas run seperti ini, atau alasan baru, butuh alasan dan `production.hpp_override` lagi. Biarkan kosong bila tidak ada alasan bisnis: sistem menghitungnya.
   - **Basis biaya konversi dalam kg**: `InputQty` = tarif x total kg bahan input, `OutputQty` = tarif x total kg output utama, `Fixed` = nominal. Satuan item dikonversi ke kg (kg/kilogram x1, kuintal x100, ton x1000; mis. 2 Ton + 500 kg = 2.500 kg); baris bersatuan lain (karung, sak, pcs) tidak ikut basis. Biaya `InputQty`/`OutputQty` pada run tanpa baris bersatuan massa di sisi itu ditolak 400 `PRODUCTION_BASIS_NO_MASS`. `qtyBasis` biaya tersimpan dalam kg.
   - **Tarif dari master standar biaya**: baris biaya dengan `standardId` memakai `defaultRate`, `costSide`, dan `basis` standar itu; nilai yang dikirim diabaikan. Standar harus aktif, gudangnya kosong (semua gudang) atau sama dengan gudang produksi, dan itemnya kosong atau ada di run (InputSide: salah satu item input; OutputSide: salah satu output utama); bila tidak, 400 `PRODUCTION_COST_STANDARD_INVALID`. Baris tanpa `standardId` (ad-hoc) hanya untuk pemegang capability `production.cost_adhoc` (bawaan Admin), dicek pada pengguna yang menyimpan draft, mengajukan, memposting, atau **menyetujui** (bukan pembuatnya); tanpa hak 403 `PRODUCTION_COST_ADHOC_FORBIDDEN`. Posting dengan baris ad-hoc dicatat di jejak audit (`PRODUCTION_COST_ADHOC`). Ubah run lama: baris biaya yang dikirim kembali persis seperti tersimpan mempertahankan tarif tersimpannya walau standarnya berubah atau dinonaktifkan. Pilih standar dari daftar standar biaya produksi, jangan mengetik tarif sendiri.
4. **Jurnal** `JV-<nomor run>` (seimbang):
   - DR Persediaan setiap item output (akun item atau 1.4.0; harus akun detail aktif, bila tidak jurnal ditolak ACCOUNT_INACTIVE / ACCOUNT_GROUP) sebesar nilai output;
   - CR Persediaan setiap item input sebesar nilai input;
   - CR **5.12 Biaya Konversi Dibebankan ke Persediaan** (akun peran `PRODUCTION_CONVERSION`) **selalu sebesar total biaya konversi**;
   - DR akun peran **`PRODUCTION_VARIANCE`** (Varians Produksi, dipilih akuntan) sebesar kekurangan nilai hasil utama karena HPP manual atau harga diketik di bawah hitungan; tanpa pemetaan peran itu run bervarians ditolak `ACCOUNT_MAPPING_MISSING` (run tanpa varians tidak membutuhkannya);
   - sisa pembulatan ke akun COGS (CR bila lebih, DR bila kurang); run tanpa hasil utama yang nilai produk sampingnya di bawah biaya: selisihnya DR COGS (rugi produksi).
   - Komponen `costs` hanya memengaruhi HPP; **tidak** membuat jurnal biaya sendiri (biaya riil tetap masuk lewat jurnal/invoice).
   - Produksi **tidak** lagi menyelesaikan antrean COGS backfill lama (penjualan yang dulu keluar saat stok minus; keputusan #6): HPP antrean itu tetap sementara sampai diselesaikan akuntan.
5. **Yield** = kg output utama / kg input x 100 (%), hanya dari baris bersatuan massa (mis. gabah 10.000 kg + karung 400 pcs -> beras 6.500 kg = 65%); disimpan di run dan per baris output utama (kosong untuk baris bukan massa). Bila data mesin/waktu diisi, metrik OEE dihitung per mesin (OEE tetap memakai qty apa adanya). Jumlah pada pengajuan persetujuan produksi = kg input.

Ubah run (`prod_run_update`): efek lama dibalik (setiap baris stok persis sebesar nilainya di buku nilai, semua jurnal berawalan `JV-<nomor>` dibatalkan), lalu efek baru diterapkan dengan **nomor run yang sama** dan jurnal revisi `JV-<nomor>-R<n>`; output diterima ulang pada hari perubahan. Perubahan yang hanya mengubah header (mesin, shift, catatan, waktu OEE, proses) dan tidak mengubah tanggal, gudang, baris input/output, harga, biaya, `hppOverride`, atau alasannya tidak membalik apa pun: stok, nilai, dan jurnal tetap. Setiap ubah menyalin header run dan baris lama yang diganti (bahan/hasil, biaya, proses, downtime, mesin; ubah header hanya proses dan OEE) ke arsip revisi `document_revisions` (hanya-tambah) sebelum dihapus. Pembatalan (`prod_run_cancel`): stok dan nilai dibalik persis, jurnal (termasuk revisi) dibatalkan. Bila barang output (juga produk samping bernilai 0) atau input sudah keluar sejak run diposting, keduanya mengoreksi nilai yang ikut keluar otomatis (true-up): satu jurnal `JV-YYYYMM-NNNN` per mutasi yang dibalik, bertanggal hari perubahan/pembatalan, Persediaan item lawan COGS; sisa nilai saat stok jadi 0 ikut disapu ke COGS. Jurnal itu tidak berawalan `JV-<nomor>`, jadi tidak ikut dibatalkan ubah atau pembatalan berikutnya. Keduanya ditolak 400 `PRODUCTION_OUTPUT_USED` (menyebut nomor dokumennya) bila output run sudah dipilih sebagai batch dokumen lain yang aktif, juga lewat izin stok minus, dan 409 `TRUE_UP_PRE_BASELINE` / `TRUE_UP_UNEXPLAINED` bila koreksinya tidak bisa dihitung otomatis (jurnal manual akuntan). Run lama yang dulu menyelesaikan antrean COGS backfill membalik penyelesaian itu lebih dulu; bila tidak bisa dibalik otomatis (jurnalnya dari sebelum buku nilai, atau barangnya sudah keluar sesudahnya) ditolak 409 `REVERSAL_NEEDS_TRUE_UP` (koreksi lewat jurnal akuntan). Run lama yang dibatalkan/diubah sebelum koreksi ini ada didaftar skrip baca-saja `e6-production-output-used`.

### Mengolah barang titipan Customer

Kirim `consignmentOwnerId` = Customer pemilik bahan. Minimal satu bahan harus barang titipan Customer itu; bahan sendiri (karung, bahan bakar) boleh ikut, barang titipan Customer lain tidak. Jangan mengisi harga hasil, NRV produk samping, atau HPP manual (`CONSIGNMENT_PRICE_NOT_ALLOWED`). Semua hasil, juga produk sampingnya, masuk sebagai barang titipan Customer itu, bernilai bahan sendiri ditambah biaya konversi, bukan nilai bahannya. Hasilnya dikembalikan dengan Surat Jalan `CONSIGNMENT_RETURN`; jasa olahnya ditagih dengan Invoice jasa. Bila pengguna menyebut bahan milik Customer, tanyakan Customer yang mana; jangan mencatatnya sebagai bahan sendiri.

### Persetujuan

- `needsApproval(role)` bernilai benar untuk peran tanpa capability `approval.bypass` (bawaan hanya Admin yang bypass).
- Dibuat-baru: posting draft oleh non-bypass menghasilkan `ApprovalRequest` tipe **ProductionRun** (HTTP 202 `pendingApproval:true`); payload draft dieksekusi saat disetujui dengan aktor = pengaju.
- Mutasi run yang sudah ada juga di-gate: `PUT /production-runs/:id` oleh non-bypass menjadi `ApprovalRequest` tipe **ProductionRunEdit** (`documentId/documentNumber` terisi, payload = body asli + snapshot `_before` untuk perbandingan). **Satu pengajuan Pending per target**; pengajuan kedua ditolak 409. `GET /approvals/pending` menunjukkan target yang sedang pending.
- Antrian `ProductionRun` lama tanpa draft tetap bisa disetujui.
- Pembatalan run **tidak** melewati antrian, tetapi butuh capability `doc.cancel`.
- Izin stok minus: `allowNegativeStock=true` butuh capability `inventory.negative_stock` **dan** `negativeStockReason` minimal 10 karakter (juga pada pembatalan run).
- Lewat AIRA: `prod_draft_create`, `prod_draft_update`, dan `prod_draft_delete` langsung di level Standar dan Langsung; `prod_draft_post`, `prod_run_update`, dan `prod_run_cancel` menunggu persetujuan di level Standar. Di level Langsung semuanya langsung dijalankan; aturan persetujuan dokumennya (peran tanpa `approval.bypass`, HPP di bawah hitungan) tetap berlaku seperti di layar. Tool `prod_draft_*` berstatus `draftCapable`: untuk non-Admin hasilnya hanya draft/pengajuan, bukan posting.

### Jebakan umum

1. **`POST /production-runs` membuat DRAFT, bukan run.** Nama tool `prod_draft_create` (dulu `prod_run_create`) sengaja diganti agar tidak menyesatkan. Run baru muncul di `prod_run_list` hanya setelah `prod_draft_post` sukses (atau disetujui).
2. **Posting oleh non-Admin berarti menunggu persetujuan** (202). Jangan menganggap stok sudah berubah; cek status draft `PendingApproval` / `Posted`.
3. **Draft gagal posting tidak hilang**: status tetap `Draft`, lihat `lastError` di `prod_draft_get`, perbaiki dengan `prod_draft_update`, posting ulang. Bila persetujuannya yang gagal, draft tetap `PendingApproval` dan `lastError` memuat alasannya; permintaannya bisa disetujui lagi sesudah sebabnya dibereskan.
4. **Produk samping wajib NRV** (`unitPrice`), kalau tidak payload ditolak. Jangan memberi NRV lebih besar dari biaya total: HPP output utama menjadi 0.
5. **`prod_run_update` menggantikan seluruh baris** input/output; kirim daftar lengkap, bukan delta. Pada non-Admin ubah hanya diantrekan (202) dan satu pengajuan Pending per run.
6. **Pembatalan bisa ditolak** bila stok output sudah terpakai (stok tidak cukup untuk dibalik) kecuali bypass minus dengan alasan.
7. **OEE hanya terisi bila run memuat mesin/waktu** (`runMachines`, `plannedStart/End`, `downtimes`). Field lama `machineId`, `startAt`, `endAt`, `goodQty`, `rejectQty` diabaikan.
8. **Guard dasbor**: semua `/inventory/dashboard/*` (termasuk dasbor produksi & OEE) dijaga modul `inventory`, bukan `production`. Di `prod_dash_production`, `loadedHpp.avgLoadedHppPerKg` dibagi total kg hasil utama SEMUA produk periode (`totalMainKg`), bukan hanya 5 produk di `perProduct`; produk samping tidak masuk hasil utama; run yang tidak berbasis kg (tanpa kg bahan, atau ada hasil utama pcs/karung; aturan laporan biaya produksi) tetap di total Rp tetapi tidak di angka per kg (`runsOnKgBasis`), dan `avgLoadedHppPerKg` null bila tidak ada satu pun run berbasis kg.
9. **Hapus master**: mesin yang pernah dipakai tidak bisa dihapus (409, nonaktifkan); proses/standar biaya yang sudah dipakai hanya dinonaktifkan; hapus keduanya butuh `doc.cancel`.
10. **Gudang run**: input dan output memakai gudang yang sama (`warehouseId`, bawaan gudang bawaan aktif).
11. **Tahun fiskal**: tanggal produksi harus di tahun fiskal terbuka saat posting (bukan saat simpan draft).

### Peta istilah

| Istilah bisnis | Padanan sistem |
|----------------|----------------|
| Input produksi / catat produksi | `ProductionRunDraft` (`DPR-YYYYMM-NNNN`) |
| Data Produksi / proses produksi / run | `ProductionRun` (nomor run; jurnal `JV-<nomor>`) |
| Posting / ACC produksi | `prod_draft_post` (201 langsung / 202 menunggu persetujuan) |
| Bahan baku / input | `ProductionRunItem` lineType `Input` (mis. GKP/GKG, PK, Glosor) |
| Hasil utama / output utama | lineType `Output`, `isByProduct=false` (mis. PK, Beras) |
| Produk samping | `isByProduct=true` (bekatul, broken, menir, sekam, reject) - wajib punya NRV |
| NRV (nilai realisasi bersih) | `unitPrice` produk samping |
| Yield / rendemen | `yieldPct` = kg output utama / kg input x 100 (baris kg/ton/kuintal saja) |
| HPP terbebani / loaded HPP | `computedHpp` per kg output utama (+ `hppOverride`) |
| Biaya konversi | `ProductionRunCost` dari `ProductionCostStandard` (InputSide/OutputSide; basis InputQty/OutputQty/Fixed) |
| Akun 5.12 | Biaya Konversi Dibebankan ke Persediaan |
| Akun 5.1 | HPP Beras / COGS |
| Mesin | `Machine` (kapasitas ideal `idealRatePerHour`) |
| Proses (giling, sortir, ...) | `ProductionProcess` (via `processIds`) |
| OEE | Availability x Performance x Quality; `prod_dash_oee` |
| Downtime | `ProductionDowntime` (kategori, alasan, `durationMin`) |
| Shift / kepala shift | `shift`, `shiftLead` pada run |
| Pengajuan ubah produksi | `ApprovalRequest` tipe `ProductionRunEdit` |
| Maklon, giling titipan | run dengan `consignmentOwnerId` |
| Stok minus bypass | `allowNegativeStock` + `negativeStockReason` + capability `inventory.negative_stock` |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`mach_create`](#mach_create) | write | tidak | `POST /api/inventory/machines` |
| [`mach_delete`](#mach_delete) | critical | tidak | `DELETE /api/inventory/machines/:id` |
| [`mach_get`](#mach_get) | read | - | `GET /api/inventory/machines/:id` |
| [`mach_list`](#mach_list) | read | - | `GET /api/inventory/machines` |
| [`mach_update`](#mach_update) | write | tidak | `PUT /api/inventory/machines/:id` |
| [`prod_cost_create`](#prod_cost_create) | write | tidak | `POST /api/inventory/production-cost-standards` |
| [`prod_cost_delete`](#prod_cost_delete) | critical | tidak | `DELETE /api/inventory/production-cost-standards/:id` |
| [`prod_cost_list`](#prod_cost_list) | read | - | `GET /api/inventory/production-cost-standards` |
| [`prod_cost_update`](#prod_cost_update) | write | tidak | `PUT /api/inventory/production-cost-standards/:id` |
| [`prod_dash_oee`](#prod_dash_oee) | read | - | `GET /api/inventory/dashboard/oee` |
| [`prod_dash_production`](#prod_dash_production) | read | - | `GET /api/inventory/dashboard/production` |
| [`prod_dash_stats`](#prod_dash_stats) | read | - | `GET /api/inventory/dashboard/production-stats` |
| [`prod_dash_yield_trend`](#prod_dash_yield_trend) | read | - | `GET /api/inventory/dashboard/yield-trend` |
| [`prod_draft_create`](#prod_draft_create) | write | ya | `POST /api/inventory/production-runs` |
| [`prod_draft_delete`](#prod_draft_delete) | write | ya | `DELETE /api/inventory/production-runs/drafts/:id` |
| [`prod_draft_get`](#prod_draft_get) | read | - | `GET /api/inventory/production-runs/drafts/:id` |
| [`prod_draft_list`](#prod_draft_list) | read | - | `GET /api/inventory/production-runs/drafts` |
| [`prod_draft_post`](#prod_draft_post) | critical | ya | `POST /api/inventory/production-runs/drafts/:id/post` |
| [`prod_draft_update`](#prod_draft_update) | write | ya | `PUT /api/inventory/production-runs/drafts/:id` |
| [`prod_proc_create`](#prod_proc_create) | write | tidak | `POST /api/inventory/production-processes` |
| [`prod_proc_delete`](#prod_proc_delete) | critical | tidak | `DELETE /api/inventory/production-processes/:id` |
| [`prod_proc_list`](#prod_proc_list) | read | - | `GET /api/inventory/production-processes` |
| [`prod_proc_update`](#prod_proc_update) | write | tidak | `PUT /api/inventory/production-processes/:id` |
| [`prod_run_cancel`](#prod_run_cancel) | critical | tidak | `PUT /api/inventory/production-runs/:id/cancel` |
| [`prod_run_get`](#prod_run_get) | read | - | `GET /api/inventory/production-runs/:id` |
| [`prod_run_list`](#prod_run_list) | read | - | `GET /api/inventory/production-runs` |
| [`prod_run_summary`](#prod_run_summary) | read | - | `GET /api/inventory/production-runs/summary` |
| [`prod_run_update`](#prod_run_update) | critical | ya | `PUT /api/inventory/production-runs/:id` |

## Rincian tool

### mach_create

**Ringkasan:** Membuat master mesin produksi (kode, nama, kapasitas ideal per jam untuk perhitungan OEE, satuan).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Handler:** `POST /api/inventory/machines` (src/routes/inventory/machines.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `code` | body | `string` | ya | Kode mesin unik. |
| `name` | body | `string` | ya | Nama. |
| `idealRatePerHour` | body | `number` | tidak | Kapasitas ideal per jam (dasar komponen performance OEE). |
| `unit` | body | `string` | tidak | Satuan kapasitas (mis. kg). |
| `isActive` | body | `boolean` | tidak | Status aktif. |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Contoh pemanggilan**

```json
{
  "tool": "mach_create",
  "args": {
    "code": "<code>",
    "name": "<name>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat mesin baru <code>"
}
```

**Isi hasil:** Mesin yang dibuat (201).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya master).

**Teks konfirmasi:** Buat mesin baru[ {code}]

**Error umum**

- 409: kode mesin sudah ada

**Tool terkait:** [`mach_update`](#mach_update), [`mach_list`](#mach_list)

### mach_delete

**Ringkasan:** Menghapus permanen master mesin. Ditolak (409) bila mesin sudah dipakai di proses produksi atau catatan downtime; gunakan mach_update isActive=false untuk menonaktifkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Handler:** `DELETE /api/inventory/machines/:id` (src/routes/inventory/machines.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID mesin. |

**Contoh pemanggilan**

```json
{
  "tool": "mach_delete",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Hapus permanen mesin <id>"
}
```

**Isi hasil:** {message: 'Mesin dihapus.', deleted: true}

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; hard delete master mesin.

**Teks konfirmasi:** Hapus permanen mesin {id}

**Error umum**

- 409: mesin sudah dipakai di produksi/downtime
- 404: mesin tidak ditemukan

### mach_get

**Ringkasan:** Detail satu mesin produksi: kode, nama, kapasitas ideal per jam, satuan, status aktif, catatan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul production: isinya data kerja modul Produksi.
- **Handler:** `GET /api/inventory/machines/:id` (src/routes/inventory/machines.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID mesin. |

**Contoh pemanggilan**

```json
{
  "tool": "mach_get",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek mesin {id, code, name, idealRatePerHour, unit, isActive, notes}.>"
}
```

**Isi hasil:** Objek mesin {id, code, name, idealRatePerHour, unit, isActive, notes}.

**Error umum**

- 404: mesin tidak ditemukan

### mach_list

**Ringkasan:** Daftar mesin produksi (master): kode, nama, kapasitas ideal per jam (untuk OEE), satuan, status aktif.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Catatan akses:** GET data referensi terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul production: isinya data kerja modul Produksi.
- **Handler:** `GET /api/inventory/machines` (src/routes/inventory/machines.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `active` | query | `string` | tidak | 'true' / 'false' untuk menyaring mesin aktif/nonaktif; kosong = semua. |

**Contoh pemanggilan**

```json
{
  "tool": "mach_list",
  "args": {
    "active": "<active>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data:[mesin]}.>"
}
```

**Isi hasil:** {data:[mesin]}.

**Tool terkait:** [`mach_get`](#mach_get), [`prod_dash_oee`](#prod_dash_oee)

### mach_update

**Ringkasan:** Mengubah master mesin (nama, kode, kapasitas ideal, satuan, aktif, catatan). Run lama tidak dihitung ulang.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Handler:** `PUT /api/inventory/machines/:id` (src/routes/inventory/machines.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID mesin. |
| `code` | body | `string` | tidak | Kode. |
| `name` | body | `string` | tidak | Nama. |
| `idealRatePerHour` | body | `number` | tidak |  |
| `unit` | body | `string` | tidak | Satuan. |
| `isActive` | body | `boolean` | tidak | false = nonaktifkan mesin (histori OEE tetap). |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["idealRatePerHour"]`): `idealRatePerHour`, `notes`

**Contoh pemanggilan**

```json
{
  "tool": "mach_update",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah mesin <id>"
}
```

**Isi hasil:** Mesin setelah diperbarui.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Ubah mesin {id}

**Error umum**

- 404: mesin tidak ditemukan

### prod_cost_create

**Ringkasan:** Membuat standar biaya produksi (nama, sisi InputSide/OutputSide, basis InputQty/OutputQty/Fixed, tarif bawaan, akun biaya, cakupan item/gudang). Dipakai menghitung HPP loaded pada produksi; tidak menjurnal sendiri. Butuh capability production.cost_adhoc (bawaan hanya Admin): tarif standar menentukan biaya konversi setiap run yang memakainya.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `production` / `edit`, capability `production.cost_adhoc`)
- **Handler:** `POST /api/inventory/production-cost-standards` (src/routes/inventory/productionCostStandards.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | body | `string` | ya | Nama. |
| `description` | body | `string` | tidak | Keterangan. |
| `costSide` | body | enum: `InputSide`, `OutputSide` | ya | InputSide / OutputSide - sisi biaya. |
| `basis` | body | enum: `InputQty`, `OutputQty`, `Fixed` | ya | InputQty = tarif x total kg input; OutputQty = tarif x total kg output utama; Fixed = nominal tetap. Hanya baris bersatuan kg/ton/kuintal yang dihitung; basis per kg tanpa baris bersatuan massa ditolak (PRODUCTION_BASIS_NO_MASS). |
| `defaultRate` | body | `number` | ya | Tarif bawaan (>= 0). |
| `costAccountId` | body | `uuid` | tidak | Opsional UUID akun beban/biaya. |
| `itemId` | body | `uuid` | tidak |  |
| `warehouseId` | body | `uuid` | tidak | gudang produksi yg dipilih, atau yang berlaku semua gudang (null). |

**Contoh pemanggilan**

```json
{
  "tool": "prod_cost_create",
  "args": {
    "name": "<name>",
    "costSide": "InputSide",
    "basis": "InputQty",
    "defaultRate": 1
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat standar biaya produksi baru, tarif Rp 1"
}
```

**Isi hasil:** Standar biaya yang dibuat (201).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok langsung (memengaruhi HPP produksi mendatang).

**Teks konfirmasi:** Buat standar biaya produksi baru[, tarif Rp {defaultRate}]

**Prasyarat**

- Pengguna memiliki capability production.cost_adhoc.

**Error umum**

- 403: tanpa capability production.cost_adhoc atau tanpa izin ubah modul production

**Tool terkait:** [`prod_cost_update`](#prod_cost_update), [`prod_draft_create`](#prod_draft_create)

### prod_cost_delete

**Ringkasan:** Menghapus standar biaya produksi: bila sudah dipakai di run, hanya DINONAKTIFKAN (soft); bila belum pernah dipakai, dihapus permanen. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `production` / `edit`, capability `doc.cancel`)
- **Handler:** `DELETE /api/inventory/production-cost-standards/:id` (src/routes/inventory/productionCostStandards.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID standar biaya. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_cost_delete",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Hapus atau nonaktifkan standar biaya produksi <id>"
}
```

**Isi hasil:** {message, deleted:true} atau {message, deactivated:true}.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; deactivate atau hard delete master.

**Teks konfirmasi:** Hapus atau nonaktifkan standar biaya produksi {id}

**Prasyarat**

- Pengguna memiliki capability doc.cancel.

**Error umum**

- 404: standar tidak ditemukan
- 403: tanpa capability doc.cancel

### prod_cost_list

**Ringkasan:** Daftar standar biaya produksi (komponen biaya konversi: sisi input/output, basis perhitungan, tarif bawaan, akun biaya). Filter aktif, sisi biaya, serta item/gudang (menyertakan standar umum tanpa item/gudang).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul production: jawabannya memuat tarif biaya produksi.
- **Handler:** `GET /api/inventory/production-cost-standards` (src/routes/inventory/productionCostStandards.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `active` | query | `string` | tidak | 'true'/'false'. |
| `costSide` | query | `string` | tidak | InputSide (biaya terkait bahan masuk) atau OutputSide (terkait hasil). |
| `itemId` | query | `string` | tidak | UUID item - mengembalikan standar item itu + standar umum. |
| `warehouseId` | query | `string` | tidak | UUID gudang - mengembalikan standar gudang itu + standar umum. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_cost_list",
  "args": {
    "active": "<active>",
    "costSide": "<costSide>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data:[standar biaya]}.>"
}
```

**Isi hasil:** {data:[standar biaya]}.

**Tool terkait:** [`prod_cost_create`](#prod_cost_create)

### prod_cost_update

**Ringkasan:** Mengubah standar biaya produksi. Run lama menyimpan snapshot sehingga tidak terpengaruh; hanya produksi berikutnya. Butuh capability production.cost_adhoc (bawaan hanya Admin), juga untuk mengaktifkan/menonaktifkan.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin (modul `production` / `edit`, capability `production.cost_adhoc`)
- **Handler:** `PUT /api/inventory/production-cost-standards/:id` (src/routes/inventory/productionCostStandards.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID standar biaya. |
| `name` | body | `string` | tidak | Nama. |
| `description` | body | `string` | tidak | Keterangan. |
| `costSide` | body | enum: `InputSide`, `OutputSide` | tidak |  |
| `basis` | body | enum: `InputQty`, `OutputQty`, `Fixed` | tidak |  |
| `defaultRate` | body | `number` | tidak |  |
| `costAccountId` | body | `uuid` | tidak |  |
| `itemId` | body | `uuid` | tidak |  |
| `warehouseId` | body | `uuid` | tidak | gudang produksi yg dipilih, atau yang berlaku semua gudang (null). |
| `isActive` | body | `boolean` | tidak | Status aktif. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["description"]`): `description`, `costAccountId`, `itemId`, `warehouseId`

**Contoh pemanggilan**

```json
{
  "tool": "prod_cost_update",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah standar biaya produksi <id>"
}
```

**Isi hasil:** Standar biaya setelah diperbarui.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok langsung.

**Teks konfirmasi:** Ubah standar biaya produksi {id}

**Prasyarat**

- Pengguna memiliki capability production.cost_adhoc.

**Error umum**

- 403: tanpa capability production.cost_adhoc atau tanpa izin ubah modul production
- 404: standar tidak ditemukan

### prod_dash_oee

**Ringkasan:** Laporan OEE (Overall Equipment Effectiveness) periode tertentu: ringkasan availability/performance/quality, tren, per shift, per mesin, dan Pareto downtime per kategori. Hanya memuat run yang dilengkapi data mesin/waktu.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Catatan akses:** Guard sebenarnya modul 'inventory' (bukan 'production').
- **Handler:** `GET /api/inventory/dashboard/oee` (src/routes/inventory/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `startDate` | query | `date` | tidak | Awal periode (YYYY-MM-DD). Bawaan awal bulan berjalan. |
| `endDate` | query | `date` | tidak | Akhir periode (YYYY-MM-DD). Bawaan akhir bulan berjalan. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_dash_oee",
  "args": {
    "startDate": "2026-01-31",
    "endDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {summary, trend, perShift, perMachine, downtimeByCategory}.>"
}
```

**Isi hasil:** Objek {summary, trend, perShift, perMachine, downtimeByCategory}.

**Tool terkait:** [`mach_list`](#mach_list), [`prod_run_get`](#prod_run_get)

### prod_dash_production

**Ringkasan:** Dasbor produksi komprehensif untuk satu periode (bawaan bulan berjalan) dibanding periode sebelumnya dengan durasi sama: volume input/output, yield, biaya, tren harian. Dapat difilter per item output. loadedHpp.avgLoadedHppPerKg = biaya bersih (bahan + biaya − nilai produk samping) / total kg hasil utama SEMUA produk periode (bukan hanya 5 teratas di perProduct), hanya dari produksi berbasis kg (ada kg bahan, ada kg hasil utama, tidak ada hasil utama pcs/karung; aturan yang sama dengan laporan biaya produksi dan laporan harian); null bila tidak ada produksi berbasis kg (bukan Rp 0).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Catatan akses:** Guard sebenarnya modul 'inventory' (bukan 'production').
- **Handler:** `GET /api/inventory/dashboard/production` (src/routes/inventory/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `itemId` | query | `string` | tidak | Opsional: batasi ke satu item (UUID InventoryItem). |
| `startDate` | query | `date` | tidak | Awal periode (YYYY-MM-DD). Bawaan awal bulan berjalan. |
| `endDate` | query | `date` | tidak | Akhir periode (YYYY-MM-DD, inklusif sampai 23:59:59). Bawaan akhir bulan berjalan. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_dash_production",
  "args": {
    "itemId": "<id>",
    "startDate": "2026-01-31"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek dasbor produksi (ringkasan periode, pembanding periode lalu, tren, rincian per item)>"
}
```

**Isi hasil:** Objek dasbor produksi (ringkasan periode, pembanding periode lalu, tren, rincian per item). loadedHpp: perProduct (5 hasil utama terbesar, tanpa produk samping), totalMaterialCost, totalCostInputSide, totalCostOutputSide, totalByproductValue, totalLoadedHpp, avgLoadedHppPerKg (null tanpa produksi berbasis kg), runsWithHppCount, totalMainKg (pembagi per kg), runsOnKgBasis (produksi yang dihitung di angka per kg; bisa lebih kecil dari runsWithHppCount).

**Tool terkait:** [`prod_dash_stats`](#prod_dash_stats), [`prod_dash_oee`](#prod_dash_oee)

### prod_dash_stats

**Ringkasan:** Statistik produksi ringkas: total proses produksi aktif (tidak dibatalkan), jumlah bulan ini, dan rata-rata yield (%) dari 50 proses terakhir.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Catatan akses:** Guard sebenarnya modul 'inventory' (bukan 'production'): peran dengan izin lihat stok dapat membacanya.
- **Handler:** `GET /api/inventory/dashboard/production-stats` (src/routes/inventory/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "prod_dash_stats",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {totalRuns, thisMonthRuns, avgYield}.>"
}
```

**Isi hasil:** Objek {totalRuns, thisMonthRuns, avgYield}.

**Tool terkait:** [`prod_dash_production`](#prod_dash_production), [`prod_dash_yield_trend`](#prod_dash_yield_trend)

### prod_dash_yield_trend

**Ringkasan:** Rata-rata yield produksi (%) per bulan selama 6 bulan terakhir, beserta rata-rata keseluruhan, nilai terbaru, dan selisih persen terhadap bulan sebelumnya.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Catatan akses:** Guard sebenarnya modul 'inventory' (bukan 'production').
- **Handler:** `GET /api/inventory/dashboard/yield-trend` (src/routes/inventory/dashboard.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "prod_dash_yield_trend",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {months:[{month, avgYield,...}], overallAvg, latest, deltaPct}.>"
}
```

**Isi hasil:** Objek {months:[{month, avgYield,...}], overallAvg, latest, deltaPct}.

### prod_draft_create

**Ringkasan:** Menyimpan input produksi sebagai DRAFT (nomor DPR-YYYYMM-NNNN, status Draft). Tidak ada efek stok, jurnal, HPP rata-rata, COGS, laporan maupun OEE; hanya memvalidasi payload dan mengembalikan warnings (mis. stok input kurang). Posting dilakukan terpisah via prod_draft_post.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Handler:** `POST /api/inventory/production-runs` (src/routes/inventory/productionRuns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal produksi (YYYY-MM-DD). |
| `warehouseId` | body | `uuid` | tidak | UUID gudang tempat input dikonsumsi dan output disimpan. |
| `consignmentOwnerId` | body | `uuid` | tidak | ID Customer untuk jasa olah barang titipannya. Bahan titipan ditulis sebagai barang titipan Customer itu (inv_items_list ownerId), hasil ditulis sebagai barang biasa; tanpa unitPrice hasil, NRV, dan hppOverride. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `referenceType` | body | `string` | tidak |  |
| `referenceId` | body | `string` | tidak |  |
| `referenceNumber` | body | `string` | tidak |  |
| `inputs` | body | `array<object>` | ya | Baris bahan input: [{itemId, quantity, sourceMovementId?(batch)}]. |
| `inputs[].itemId` | body | `string` | ya |  |
| `inputs[].quantity` | body | `number` | ya |  |
| `inputs[].sourceMovementId` | body | `uuid` | tidak | Batch masuk asal input (penelusuran qty saja; nilai input dari buku nilai persediaan, bukan biaya batch). Batch harus ada di gudang produksi dan sisanya cukup untuk semua baris yang memakainya; mengubah tetap boleh memakai batch lama run itu. |
| `inputs[].batchUnitCost` | body | `number` | tidak | Diabaikan (hanya agar draft lama tetap valid); jangan dikirim. Biaya bahan dihitung server. |
| `outputs` | body | `array<object>` | ya | Baris output: [{itemId, quantity, unitPrice?, isByProduct}]. Output utama tanpa unitPrice diisi HPP terhitung; produk samping WAJIB unitPrice (NRV). |
| `outputs[].itemId` | body | `string` | ya |  |
| `outputs[].quantity` | body | `number` | ya |  |
| `outputs[].unitPrice` | body | `number` | tidak |  |
| `outputs[].isByProduct` | body | `boolean` | tidak |  |
| `costs` | body | `array<object>` | tidak | Komponen biaya konversi untuk menghitung HPP; tidak menjurnal sendiri. Baris dengan standardId memakai tarif (defaultRate), costSide, dan basis dari standar biaya aktif gudang produksi (atau semua gudang): rate/costSide/basis yang dikirim diabaikan. Baris tanpa standardId (ad-hoc) hanya untuk pemegang production.cost_adhoc dan dicatat di jejak audit. Perubahan: baris yang dikirim kembali persis seperti tersimpan mempertahankan tarif tersimpannya. |
| `costs[].standardId` | body | `uuid` | tidak | Standar biaya produksi (master). Bila diisi, tarif, costSide, dan basis diambil dari standar itu. |
| `costs[].description` | body | `string` | ya |  |
| `costs[].costSide` | body | enum: `InputSide`, `OutputSide` | ya |  |
| `costs[].basis` | body | enum: `InputQty`, `OutputQty`, `Fixed` | ya |  |
| `costs[].rate` | body | `number` | ya | Diabaikan bila standardId diisi (tarif dari standar). Tanpa standardId: tarif ad-hoc, butuh production.cost_adhoc. |
| `costs[].costAccountId` | body | `uuid` | tidak |  |
| `hppOverride` | body | `number` | tidak | Opsional: HPP manual per satuan output utama (>= 0), paling tinggi sebesar HPP hitungan sistem (biaya bahan + konversi − NRV produk samping, dibagi qty hasil utama); di atasnya ditolak 400 PRODUCTION_HPP_ABOVE_COST. Selisih di bawah hitungan dijurnal DR akun terpetakan PRODUCTION_VARIANCE. Butuh capability production.hpp_override dan hppOverrideReason. |
| `hppOverrideReason` | body | `string` | tidak | Alasan HPP manual atau harga hasil utama yang diketik (minimal 10, maksimal 500 karakter); wajib bila hppOverride diisi atau ada harga output utama > 0. Perubahan yang mengirim kembali HPP manual dan harga persis seperti tersimpan memakai alasan tersimpan. |
| `processIds` | body | `array<uuid>` | tidak | Daftar UUID proses produksi yang dilalui. |
| `plannedStart` | body | `date` | tidak | B2 multi-mesin: jendela shift standar (planned production time) & istirahat. |
| `plannedEnd` | body | `date` | tidak |  |
| `breakStart` | body | `date` | tidak |  |
| `breakEnd` | body | `date` | tidak |  |
| `runMachines` | body | `array<object>` | tidak | Mesin paralel [{machineId, startAt, endAt}] untuk OEE. |
| `runMachines[].machineId` | body | `uuid` | ya |  |
| `runMachines[].startAt` | body | `date` | tidak |  |
| `runMachines[].endAt` | body | `date` | tidak |  |
| `shift` | body | `string` | tidak | "1" \| "2" \| "3" |
| `shiftLead` | body | `string` | tidak | kepala shift (teks bebas) |
| `manpowerCount` | body | `number` | tidak |  |
| `goodQty` | body | `number` | tidak | LEGACY — diabaikan |
| `rejectQty` | body | `number` | tidak | LEGACY — diabaikan |
| `downtimes` | body | `array<object>` | tidak | Catatan downtime [{machineId, category, reason, durationMin}]. |
| `downtimes[].machineId` | body | `uuid` | tidak |  |
| `downtimes[].category` | body | `string` | ya |  |
| `downtimes[].reason` | body | `string` | tidak |  |
| `downtimes[].durationMin` | body | `number` | ya |  |
| `machineId` | body | `uuid` | tidak | tidak lagi dipakai untuk compute OEE. |
| `startAt` | body | `date` | tidak |  |
| `endAt` | body | `date` | tidak |  |
| `allowNegativeStock` | body | `boolean` | tidak | Izinkan stok minus - butuh capability inventory.negative_stock dan negativeStockReason minimal 10 karakter. |
| `negativeStockReason` | body | `string` | tidak | Alasan stok minus (min 10 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "prod_draft_create",
  "args": {
    "date": "2026-01-31",
    "inputs": [
      {
        "itemId": "<id>",
        "quantity": 1
      }
    ],
    "outputs": [
      {
        "itemId": "<id>",
        "quantity": 1
      }
    ]
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<201 {draft:{id, draftNumber, status:'Draft', ...}, warnings:[string]}.>"
}
```

**Isi hasil:** 201 {draft:{id, draftNumber, status:'Draft', ...}, warnings:[string]}.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata (hanya baris production_run_drafts status Draft).

**Teks konfirmasi:** Simpan draft produksi[ tanggal {date}]. Stok dan jurnal belum berubah

**Prasyarat**

- Item input/output aktif.
- Bila allowNegativeStock=true: pengguna punya capability inventory.negative_stock.

**Error umum**

- 400: validasi payload (mis. alasan < 10 karakter, produk samping tanpa NRV)
- 403: tidak berwenang mengizinkan stok minus
- 400 PRODUCTION_COST_STANDARD_INVALID: baris biaya menyebut standardId yang tidak ada, tidak aktif, milik gudang lain, atau khusus item yang tidak ada di run (InputSide: item input; OutputSide: hasil utama); pilih standar aktif lewat daftar standar biaya produksi
- 403 PRODUCTION_COST_ADHOC_FORBIDDEN: baris biaya tanpa standardId (ad-hoc) butuh capability production.cost_adhoc (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; pakai standar biaya
- 400 PRODUCTION_HPP_REASON_REQUIRED: hppOverride atau harga output utama diketik tanpa hppOverrideReason minimal 10 karakter
- 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: hppOverride atau harga output utama diketik butuh capability production.hpp_override (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; kosongkan agar dihitung sistem
- 400 CONSIGNMENT_OWNER_INVALID / CONSIGNMENT_INPUT_REQUIRED / CONSIGNMENT_PRICE_NOT_ALLOWED / ITEM_CONSIGNED: Customer bukan Customer aktif, tidak ada bahan titipannya, ada harga atau HPP yang diketik, atau barang titipan dipakai tanpa Customer pemiliknya

**Tool terkait:** [`prod_draft_update`](#prod_draft_update), [`prod_draft_post`](#prod_draft_post), [`prod_draft_list`](#prod_draft_list), [`inv_item_batches`](persediaan.md#inv_item_batches)

### prod_draft_delete

**Ringkasan:** Membuang draft produksi (soft delete: status menjadi Discarded dan hilang dari daftar). Hanya selagi status Draft dan oleh pembuat draft atau pemegang approval.bypass. Tidak berefek ke stok/jurnal.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Catatan akses:** Pembuat draft atau pemegang approval.bypass.
- **Handler:** `DELETE /api/inventory/production-runs/drafts/:id` (src/routes/inventory/productionRunDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft produksi. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_draft_delete",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{message: 'Draft produksi dihapus.'}>"
}
```

**Isi hasil:** {message: 'Draft produksi dihapus.'}

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (draft ditandai Discarded).

**Teks konfirmasi:** Buang draft produksi {id}

**Error umum**

- 403: hanya pembuat draft yang boleh menghapusnya
- 409 SCHEDULE_OTHER_MAKER: draft ini dibuat jadwal (AIRA Otomatis) yang tokennya dibuat orang lain; hanya jadwal buatan orang itu, atau pemegang approval.bypass, yang bisa mengelolanya. Jangan membuat salinannya
- 404: draft tidak ditemukan
- 400: draft bukan berstatus Draft

**Tool terkait:** [`prod_draft_list`](#prod_draft_list)

### prod_draft_get

**Ringkasan:** Detail satu draft produksi lengkap dengan payload (isian formulir), ringkasan, status, lastError (alasan gagal posting terakhir), dan nomor run bila sudah diposting.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Handler:** `GET /api/inventory/production-runs/drafts/:id` (src/routes/inventory/productionRunDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft produksi. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_draft_get",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek draft {id, draftNumber, status, date, payload, summary (consignmentOwner = nama Cust>"
}
```

**Isi hasil:** Objek draft {id, draftNumber, status, date, payload, summary (consignmentOwner = nama Customer jasa olah), lastError, postedRunId, postedRunNumber, createdBy}.

**Error umum**

- 404: draft produksi tidak ditemukan

**Tool terkait:** [`prod_draft_update`](#prod_draft_update), [`prod_draft_post`](#prod_draft_post)

### prod_draft_list

**Ringkasan:** Daftar draft produksi (DPR-...) tanpa payload penuh, dengan hitungan per status. Draft yang dibuang (Discarded) tidak ditampilkan. Status: Draft, PendingApproval (menunggu persetujuan), Posted (sudah jadi Data Produksi).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Handler:** `GET /api/inventory/production-runs/drafts` (src/routes/inventory/productionRunDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `PendingApproval`, `Posted` | tidak | Draft \| PendingApproval \| Posted. |
| `search` | query | `string` | tidak | Cari nomor draft, catatan, atau nomor run hasil posting. |
| `startDate` | query | `date` | tidak | Awal tanggal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Akhir tanggal (YYYY-MM-DD). |
| `page` | query | `number` | tidak | Halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (bawaan 50, maks 200). |

**Contoh pemanggilan**

```json
{
  "tool": "prod_draft_list",
  "args": {
    "status": "Draft",
    "search": "<search>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {data:[draft + createdBy + summary], total, page, limit, counts:{status:jumlah}}.>"
}
```

**Isi hasil:** Objek {data:[draft + createdBy + summary], total, page, limit, counts:{status:jumlah}}.

**Error umum**

- 400: status draft tidak dikenal / format tanggal salah

**Tool terkait:** [`prod_draft_get`](#prod_draft_get), [`prod_draft_create`](#prod_draft_create)

### prod_draft_post

**Ringkasan:** Memposting draft produksi menjadi Data Produksi. Peran dengan approval.bypass: langsung diposting (201), draft menjadi Posted + postedRunId. Peran lain: diantrekan sebagai ApprovalRequest 'ProductionRun' (202), draft menjadi PendingApproval dan manajer/Admin diberi notifikasi; efek baru terjadi saat disetujui. Pengecekan stok terjadi saat posting; bila gagal draft tetap Draft dengan lastError. HPP atau harga hasil utama yang diketik di bawah hitungan sistem juga menunggu persetujuan (202) bagi pemegang approval.bypass, kecuali ia sendiri berperan penyetujunya (Super Admin atau aturan ProductionRunHpp).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`; juga oleh pemegangnya bila HPP atau harga hasil utama diketik di bawah hitungan sistem dan ia bukan penyetujunya. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Catatan akses:** Pembuat draft atau pemegang approval.bypass. Klaim draft atomik sehingga tidak bisa dobel-posting.
- **Handler:** `POST /api/inventory/production-runs/drafts/:id/post` (src/routes/inventory/productionRunDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft produksi. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_draft_post",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Posting draft produksi <id>. Stok, HPP rata-rata, dan jurnal berubah"
}
```

**Isi hasil:** Bypass: 201 production run yang dibuat. Non-bypass: 202 {pendingApproval:true, request, message}.

**Efek pembukuan/stok:** Cabang bypass: stok input keluar (SM Out, dinilai dari buku nilai persediaan; batch terpilih hanya penelusuran, tidak menentukan nilai) & output masuk (SM In) sebesar nilai baris, termasuk produk samping NRV 0 yang ikut menurunkan rata-rata (antrean COGS backfill lama tidak lagi diselesaikan oleh produksi, keputusan #6), jurnal JV-<runNo>: DR Persediaan output / CR Persediaan input, CR akun terpetakan PRODUCTION_CONVERSION (bawaan 5.12 Biaya Konversi Dibebankan) sebesar total biaya konversi, DR akun terpetakan PRODUCTION_VARIANCE sebesar kekurangan nilai bila HPP manual atau harga output utama diketik di bawah hitungan, sisa pembulatan (atau rugi produksi tanpa hasil utama) ke akun terpetakan COGS (HPP). Nilai output tidak pernah melebihi biaya. Cabang non-bypass: hanya membuat ApprovalRequest (tanpa efek stok/jurnal sampai disetujui). Produksi untuk Customer (barang titipan): hasil masuk ke barang titipan Customer itu sebesar bahan sendiri dan biaya konversinya.

**Teks konfirmasi:** Posting draft produksi {id}. Stok, HPP rata-rata, dan jurnal berubah

**Prasyarat**

- Draft berstatus Draft.
- Stok input cukup (kecuali payload allowNegativeStock + capability inventory.negative_stock).
- Tahun fiskal aktif untuk tanggal produksi.
- Baris biaya memakai standar biaya aktif; baris ad-hoc hanya bila pemosting (atau penyetuju) punya capability production.cost_adhoc.

**Error umum**

- 403: hanya pembuat draft yang boleh memostingnya
- 409 SCHEDULE_OTHER_MAKER: draft ini dibuat jadwal (AIRA Otomatis) yang tokennya dibuat orang lain; hanya jadwal buatan orang itu, atau pemegang approval.bypass, yang bisa mengelolanya. Jangan membuat salinannya
- 400: stok input tidak cukup (draft tetap Draft, lastError terisi)
- 404: draft tidak ditemukan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 ACCOUNT_MAPPING_MISSING: peran COGS (sisa pembulatan atau rugi), PRODUCTION_CONVERSION (run dengan biaya konversi), atau PRODUCTION_VARIANCE (run dengan varians) belum dipetakan di Akun Sistem; tidak ada jatuhan ke akun lain
- 400 MOVEMENT_SOURCE_BATCH_INVALID: batch sumber input ke-N tidak ditemukan, milik item lain, sudah dibatalkan, atau bukan stok masuk; pilih batch masuk aktif item yang sama lewat prod_draft_update lalu posting ulang
- 400 ACCOUNT_INACTIVE / ACCOUNT_GROUP: akun persediaan item (atau akun INVENTORY bawaan), akun COGS, akun PRODUCTION_CONVERSION, atau akun PRODUCTION_VARIANCE yang dipakai jurnal tidak aktif atau akun grup; aktifkan akun, ganti akun item, atau petakan peran ke akun detail di Akun Sistem
- 400 PRODUCTION_COST_STANDARD_INVALID: baris biaya menyebut standardId yang tidak ada, tidak aktif, milik gudang lain, atau khusus item yang tidak ada di run (InputSide: item input; OutputSide: hasil utama); pilih standar aktif lewat daftar standar biaya produksi (juga saat disetujui, dengan hak penyetuju; pengajuan tetap Pending)
- 403 PRODUCTION_COST_ADHOC_FORBIDDEN: baris biaya tanpa standardId (ad-hoc) butuh capability production.cost_adhoc (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; pakai standar biaya (juga saat disetujui, dengan hak penyetuju; pengajuan tetap Pending)
- 400 PRODUCTION_HPP_ABOVE_COST: hppOverride di atas HPP hitungan sistem; HPP manual hanya boleh sama atau lebih rendah
- 400 PRODUCTION_PRICE_ABOVE_COST: total nilai harga output utama yang diketik melebihi biaya produksi dikurangi NRV produk samping
- 400 PRODUCTION_NRV_ABOVE_COST: NRV produk samping melebihi total biaya produksi (bahan + konversi); turunkan NRV
- 400 PRODUCTION_HPP_REASON_REQUIRED: hppOverride atau harga output utama diketik tanpa hppOverrideReason minimal 10 karakter
- 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: hppOverride atau harga output utama diketik butuh capability production.hpp_override (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; kosongkan agar dihitung sistem
- 400 ACCOUNT_MAPPING_MISSING: peran PRODUCTION_VARIANCE belum dipetakan di Akun Sistem padahal run punya varians (HPP manual atau harga diketik di bawah hitungan); minta akuntan memetakannya
- 400 CONSIGNMENT_OWNER_INVALID / CONSIGNMENT_INPUT_REQUIRED / CONSIGNMENT_PRICE_NOT_ALLOWED / ITEM_CONSIGNED: Customer bukan Customer aktif, tidak ada bahan titipannya, ada harga atau HPP yang diketik, atau barang titipan dipakai tanpa Customer pemiliknya
- 400 HPP_VARIANCE_CHANGED / HPP_APPROVAL_REQUIRED: hanya saat disetujui; selisih HPP membesar sejak diajukan (tolak lalu ajukan lagi), atau penyetujunya tidak berperan untuk HPP di bawah hitungan

**Tool terkait:** [`prod_draft_get`](#prod_draft_get), [`prod_run_get`](#prod_run_get), [`prod_run_update`](#prod_run_update)

### prod_draft_update

**Ringkasan:** Mengubah isi draft produksi (payload sama dengan prod_draft_create). Hanya selagi status Draft dan hanya oleh pembuat draft atau pemegang capability approval.bypass. Tetap tanpa efek stok/jurnal.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Catatan akses:** Pembuat draft atau pemegang approval.bypass.
- **Handler:** `PUT /api/inventory/production-runs/drafts/:id` (src/routes/inventory/productionRunDrafts.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID draft produksi. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `warehouseId` | body | `uuid` | tidak | the legacy default-warehouse fallback so user is explicit per run. |
| `consignmentOwnerId` | body | `uuid` | tidak | ID Customer untuk jasa olah barang titipannya. Bahan titipan ditulis sebagai barang titipan Customer itu (inv_items_list ownerId), hasil ditulis sebagai barang biasa; tanpa unitPrice hasil, NRV, dan hppOverride. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `referenceType` | body | `string` | tidak |  |
| `referenceId` | body | `string` | tidak |  |
| `referenceNumber` | body | `string` | tidak |  |
| `inputs` | body | `array<object>` | ya | Daftar bahan baku/input produksi (array objek). |
| `inputs[].itemId` | body | `string` | ya |  |
| `inputs[].quantity` | body | `number` | ya |  |
| `inputs[].sourceMovementId` | body | `uuid` | tidak | Batch masuk asal input (penelusuran qty saja; nilai input dari buku nilai persediaan, bukan biaya batch). Batch harus ada di gudang produksi dan sisanya cukup untuk semua baris yang memakainya; mengubah tetap boleh memakai batch lama run itu. |
| `inputs[].batchUnitCost` | body | `number` | tidak | Diabaikan (hanya agar draft lama tetap valid); jangan dikirim. Biaya bahan dihitung server. |
| `outputs` | body | `array<object>` | ya | Daftar hasil/output produksi (array objek). |
| `outputs[].itemId` | body | `string` | ya |  |
| `outputs[].quantity` | body | `number` | ya |  |
| `outputs[].unitPrice` | body | `number` | tidak |  |
| `outputs[].isByProduct` | body | `boolean` | tidak |  |
| `costs` | body | `array<object>` | tidak | Komponen biaya konversi untuk menghitung HPP; tidak menjurnal sendiri. Baris dengan standardId memakai tarif (defaultRate), costSide, dan basis dari standar biaya aktif gudang produksi (atau semua gudang): rate/costSide/basis yang dikirim diabaikan. Baris tanpa standardId (ad-hoc) hanya untuk pemegang production.cost_adhoc dan dicatat di jejak audit. Perubahan: baris yang dikirim kembali persis seperti tersimpan mempertahankan tarif tersimpannya. |
| `costs[].standardId` | body | `uuid` | tidak | Standar biaya produksi (master). Bila diisi, tarif, costSide, dan basis diambil dari standar itu. |
| `costs[].description` | body | `string` | ya |  |
| `costs[].costSide` | body | enum: `InputSide`, `OutputSide` | ya |  |
| `costs[].basis` | body | enum: `InputQty`, `OutputQty`, `Fixed` | ya |  |
| `costs[].rate` | body | `number` | ya | Diabaikan bila standardId diisi (tarif dari standar). Tanpa standardId: tarif ad-hoc, butuh production.cost_adhoc. |
| `costs[].costAccountId` | body | `uuid` | tidak |  |
| `hppOverride` | body | `number` | tidak | Opsional: HPP manual per satuan output utama (>= 0), paling tinggi sebesar HPP hitungan sistem (biaya bahan + konversi − NRV produk samping, dibagi qty hasil utama); di atasnya ditolak 400 PRODUCTION_HPP_ABOVE_COST. Selisih di bawah hitungan dijurnal DR akun terpetakan PRODUCTION_VARIANCE. Butuh capability production.hpp_override dan hppOverrideReason. |
| `hppOverrideReason` | body | `string` | tidak | Alasan HPP manual atau harga hasil utama yang diketik (minimal 10, maksimal 500 karakter); wajib bila hppOverride diisi atau ada harga output utama > 0. Perubahan yang mengirim kembali HPP manual dan harga persis seperti tersimpan memakai alasan tersimpan. |
| `processIds` | body | `array<uuid>` | tidak | Optional + order-insensitive (multiselect). Empty array = unspecified. |
| `plannedStart` | body | `date` | tidak | B2 multi-mesin: jendela shift standar (planned production time) & istirahat. |
| `plannedEnd` | body | `date` | tidak |  |
| `breakStart` | body | `date` | tidak |  |
| `breakEnd` | body | `date` | tidak |  |
| `runMachines` | body | `array<object>` | tidak | Mesin paralel dalam run; OEE dihitung per mesin + agregat line. |
| `runMachines[].machineId` | body | `uuid` | ya |  |
| `runMachines[].startAt` | body | `date` | tidak |  |
| `runMachines[].endAt` | body | `date` | tidak |  |
| `shift` | body | `string` | tidak | "1" \| "2" \| "3" |
| `shiftLead` | body | `string` | tidak | kepala shift (teks bebas) |
| `manpowerCount` | body | `number` | tidak |  |
| `goodQty` | body | `number` | tidak | LEGACY — diabaikan |
| `rejectQty` | body | `number` | tidak | LEGACY — diabaikan |
| `downtimes` | body | `array<object>` | tidak |  |
| `downtimes[].machineId` | body | `uuid` | tidak |  |
| `downtimes[].category` | body | `string` | ya |  |
| `downtimes[].reason` | body | `string` | tidak |  |
| `downtimes[].durationMin` | body | `number` | ya |  |
| `machineId` | body | `uuid` | tidak | tidak lagi dipakai untuk compute OEE. |
| `startAt` | body | `date` | tidak |  |
| `endAt` | body | `date` | tidak |  |
| `allowNegativeStock` | body | `boolean` | tidak | Use case: backdated production input where sales already reduced stock. |
| `negativeStockReason` | body | `string` | tidak | Disimpan ke audit log + ditampilkan di Dasbor "Stok Minus Aktif". |

**Contoh pemanggilan**

```json
{
  "tool": "prod_draft_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "inputs": [
      {
        "itemId": "<id>",
        "quantity": 1
      }
    ],
    "outputs": [
      {
        "itemId": "<id>",
        "quantity": 1
      }
    ]
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{draft, warnings}.>"
}
```

**Isi hasil:** {draft, warnings}.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok/HPP rata-rata (hanya memperbarui draft).

**Teks konfirmasi:** Ubah draft produksi {id}

**Prasyarat**

- Draft berstatus Draft (bukan PendingApproval/Posted).

**Error umum**

- 403: hanya pembuat draft yang boleh mengubahnya
- 409 SCHEDULE_OTHER_MAKER: draft ini dibuat jadwal (AIRA Otomatis) yang tokennya dibuat orang lain; hanya jadwal buatan orang itu, atau pemegang approval.bypass, yang bisa mengelolanya. Jangan membuat salinannya
- 404: draft tidak ditemukan
- 400: draft bukan berstatus Draft
- 400 PRODUCTION_COST_STANDARD_INVALID: baris biaya menyebut standardId yang tidak ada, tidak aktif, milik gudang lain, atau khusus item yang tidak ada di run (InputSide: item input; OutputSide: hasil utama); pilih standar aktif lewat daftar standar biaya produksi
- 403 PRODUCTION_COST_ADHOC_FORBIDDEN: baris biaya tanpa standardId (ad-hoc) butuh capability production.cost_adhoc (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; pakai standar biaya
- 400 PRODUCTION_HPP_REASON_REQUIRED: hppOverride atau harga output utama diketik tanpa hppOverrideReason minimal 10 karakter
- 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: hppOverride atau harga output utama diketik butuh capability production.hpp_override (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; kosongkan agar dihitung sistem
- 400 CONSIGNMENT_OWNER_INVALID / CONSIGNMENT_INPUT_REQUIRED / CONSIGNMENT_PRICE_NOT_ALLOWED / ITEM_CONSIGNED: Customer bukan Customer aktif, tidak ada bahan titipannya, ada harga atau HPP yang diketik, atau barang titipan dipakai tanpa Customer pemiliknya

**Tool terkait:** [`prod_draft_get`](#prod_draft_get), [`prod_draft_post`](#prod_draft_post)

### prod_proc_create

**Ringkasan:** Membuat master proses produksi (nama, deskripsi, urutan tampil).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Handler:** `POST /api/inventory/production-processes` (src/routes/inventory/productionProcesses.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | body | `string` | ya | Nama. |
| `description` | body | `string` | tidak | Keterangan. |
| `sortOrder` | body | `number` | tidak | Urutan tampil (angka kecil lebih dulu). |

**Contoh pemanggilan**

```json
{
  "tool": "prod_proc_create",
  "args": {
    "name": "<name>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat proses produksi baru"
}
```

**Isi hasil:** Proses yang dibuat (201).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok (hanya master).

**Teks konfirmasi:** Buat proses produksi baru

### prod_proc_delete

**Ringkasan:** Menghapus master proses produksi: bila sudah dipakai di run produksi, hanya dinonaktifkan; bila belum, dihapus permanen. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `production` / `edit`, capability `doc.cancel`)
- **Handler:** `DELETE /api/inventory/production-processes/:id` (src/routes/inventory/productionProcesses.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID proses. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_proc_delete",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Hapus atau nonaktifkan proses produksi <id>"
}
```

**Isi hasil:** {message, deleted:true} atau {message, deactivated:true}.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok; deactivate atau hard delete master.

**Teks konfirmasi:** Hapus atau nonaktifkan proses produksi {id}

**Error umum**

- 404: proses tidak ditemukan
- 403: tanpa capability doc.cancel

### prod_proc_list

**Ringkasan:** Daftar master proses produksi (mis. giling, sortir) beserta urutan, untuk ditautkan ke run produksi (traceability).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul production: isinya data kerja modul Produksi.
- **Handler:** `GET /api/inventory/production-processes` (src/routes/inventory/productionProcesses.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `active` | query | `string` | tidak | 'true'/'false'; kosong = semua. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_proc_list",
  "args": {
    "active": "<active>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data:[proses]}.>"
}
```

**Isi hasil:** {data:[proses]}.

### prod_proc_update

**Ringkasan:** Mengubah master proses produksi (nama, deskripsi, urutan, aktif).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Handler:** `PUT /api/inventory/production-processes/:id` (src/routes/inventory/productionProcesses.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID proses. |
| `name` | body | `string` | tidak | Nama. |
| `description` | body | `string` | tidak | Keterangan. |
| `sortOrder` | body | `number` | tidak |  |
| `isActive` | body | `boolean` | tidak | Status aktif. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["description"]`): `description`

**Contoh pemanggilan**

```json
{
  "tool": "prod_proc_update",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah proses produksi <id>"
}
```

**Isi hasil:** Proses setelah diperbarui.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok.

**Teks konfirmasi:** Ubah proses produksi {id}

**Error umum**

- 404: proses tidak ditemukan

### prod_run_cancel

**Ringkasan:** Membatalkan Data Produksi yang sudah diposting: semua mutasi stok dibalik, tiap baris persis sebesar nilainya di buku nilai persediaan (bila barangnya sudah keluar sejak run diposting, selisih nilainya dikoreksi otomatis ke COGS pada hari pembatalan; ditolak bila output run sudah dipilih sebagai batch dokumen lain), jurnal JV-<runNo> dan revisinya JV-<runNo>-R<n> dibatalkan (JV-<runNo>0 milik run lain tidak tersentuh) dengan pembatal tercatat, run ditandai batal. Izin stok minus (allowNegativeStock di body atau query) butuh alasan minimal 10 karakter dan capability inventory.negative_stock.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `production` / `edit`, capability `doc.cancel`)
- **Handler:** `PUT /api/inventory/production-runs/:id/cancel` (src/routes/inventory/productionRuns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID production run. |
| `allowNegativeStock` | query | `string` | tidak | true = lewati cek stok output cukup (admin); wajib negativeStockReason. |
| `allowNegativeStock` | body | `boolean` | tidak | true = lewati cek stok output cukup (admin); wajib negativeStockReason. |
| `negativeStockReason` | body | `string` | tidak | Alasan stok minus (min 10 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "prod_run_cancel",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Batalkan Data Produksi <id>. Stok dan jurnalnya dibalik"
}
```

**Isi hasil:** {message: 'Proses produksi berhasil dibatalkan.'}

**Efek pembukuan/stok:** Stok input dikembalikan dan stok output dikurangi, masing-masing persis sebesar nilainya di buku nilai persediaan (ditolak bila stok output tidak cukup kecuali allowNegativeStock); rata-rata mengikuti nilai buku. Bila barang item output (juga produk samping bernilai 0) atau input sudah keluar sejak run diposting, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay mutasi stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN per mutasi yang dibalik, bertanggal hari pembalikan, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation di run ini; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama. Jurnal true-up tidak berawalan JV-<runNo>, jadi tidak ikut dibatalkan ubah atau pembatalan berikutnya. Jurnal produksi JV-<runNo> dan revisinya Cancelled, saldo akun dibalik per baris jurnal.

**Teks konfirmasi:** Batalkan Data Produksi {id}. Stok dan jurnalnya dibalik

**Prasyarat**

- Pengguna memiliki capability doc.cancel.
- Run belum dibatalkan.
- Tahun buku dokumen dan jurnalnya masih terbuka.

**Error umum**

- 400: proses produksi sudah dibatalkan
- 400: stok output tidak cukup untuk dibalik
- 400: alasan < 10 karakter
- 403: tanpa capability doc.cancel
- 403 NEGATIVE_STOCK_FORBIDDEN: allowNegativeStock tanpa capability inventory.negative_stock (alasan dicek lebih dulu)
- 400 PERIOD_CLOSED: tahun buku dokumen atau jurnalnya tertutup (pesan menyebut produksi), koreksi lewat jurnal manual di periode berjalan
- 400 JOURNAL_ALREADY_REVERSED: salah satu jurnal produksi sudah dibalik dengan jurnal lain; periksa/batalkan jurnal pembaliknya dulu, tidak ada yang berubah
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 PRODUCTION_OUTPUT_USED: output run ini sudah dipilih sebagai batch (sourceMovementId) oleh dokumen lain yang aktif (produksi lain, mutasi keluar, transfer, Invoice penjualan); pesan menyebut nomor dokumennya. Batalkan dokumen itu dulu; izin stok minus tidak berlaku
- 409 TRUE_UP_PRE_BASELINE: mutasi stok run ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa mutasi run ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembalikan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembalikan butuh koreksi nilai
- 409 REVERSAL_NEEDS_TRUE_UP: penyelesaian HPP menyusul lama (antrean COGS backfill) yang dipicu run ini tidak bisa dibalik otomatis (jurnalnya dari sebelum buku nilai, atau barang item itu sudah keluar sesudahnya); koreksi lewat jurnal akuntan

**Tool terkait:** [`prod_run_get`](#prod_run_get)

### prod_run_get

**Ringkasan:** Detail satu Data Produksi: baris input/output (dengan batch sumber dan gudang), komponen biaya, mesin/downtime, jurnal buku besar aktif (JV-<runNumber>, revisi terbaru), dan glSummary dari nilai yang diposting, sama dengan laporan modal produksi: nilai bahan keluar (materialValue, satuan massa) dan kemasan keluar (packagingValue) terpisah, inputKg/mainKg/byproductKg dalam kg, nilai output utama dan produk samping masuk, conversionCredit (kredit konversi di jurnal aktif run: akun peran PRODUCTION_CONVERSION sekarang atau baris kredit konversi yang diposting, jadi tetap sama sesudah peran dipindah), conversionDiff (nilai masuk − nilai keluar), rawMaterialPerKg, packagingPerKg, glPerKg, yieldPct (null bila run tidak berbasis kg: tanpa kg bahan, tanpa kg output utama, atau ada output utama bersatuan lain seperti pcs/karung = nonMassMainOutput true).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Handler:** `GET /api/inventory/production-runs/:id` (src/routes/inventory/productionRuns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID production run. |

**Contoh pemanggilan**

```json
{
  "tool": "prod_run_get",
  "args": {
    "id": "<id>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek run lengkap + journal (atau null) + glSummary. consignmentOwner { id, name } = Custo>"
}
```

**Isi hasil:** Objek run lengkap + journal (atau null) + glSummary. consignmentOwner { id, name } = Customer jasa olah, atau null.

**Error umum**

- 404: data proses produksi tidak ditemukan

**Tool terkait:** [`prod_run_list`](#prod_run_list), [`prod_run_update`](#prod_run_update), [`prod_run_cancel`](#prod_run_cancel)

### prod_run_list

**Ringkasan:** Daftar Data Produksi yang sudah DIPOSTING (production run) dengan item input/output, mesin, dan pembuat. Filter status aktif/batal, mesin, rentang tanggal, pencarian. Draft produksi yang belum diposting TIDAK muncul di sini (lihat prod_draft_list).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Handler:** `GET /api/inventory/production-runs` (src/routes/inventory/productionRuns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `active`, `cancelled` | tidak | active = tidak dibatalkan, cancelled = dibatalkan. |
| `machineId` | query | `uuid` | tidak | UUID mesin. |
| `startDate` | query | `date` | tidak | Awal rentang (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Akhir rentang (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor run/referensi, catatan, nama/kode item. |
| `sort` | query | `string` | tidak | date\|runNumber\|yieldPct; awali '-' untuk menurun. |
| `page` | query | `number` | tidak | Halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (bawaan 50, maks 200). |

**Contoh pemanggilan**

```json
{
  "tool": "prod_run_list",
  "args": {
    "status": "active",
    "machineId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {data:[run dengan items, machine, createdBy], total, page, limit}.>"
}
```

**Isi hasil:** Objek {data:[run dengan items, machine, createdBy], total, page, limit}.

**Tool terkait:** [`prod_run_summary`](#prod_run_summary), [`prod_run_get`](#prod_run_get), [`prod_draft_list`](#prod_draft_list)

### prod_run_summary

**Ringkasan:** Total KPI Data Produksi untuk filter yang sama dengan prod_run_list: jumlah run, total qty input, output utama, produk samping, dan yield keseluruhan run yang tidak dibatalkan.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `view`)
- **Handler:** `GET /api/inventory/production-runs/summary` (src/routes/inventory/productionRuns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `active`, `cancelled` | tidak | Filter status dokumen. |
| `machineId` | query | `uuid` | tidak |  |
| `startDate` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Kata kunci pencarian (nomor dokumen / nama). |

**Contoh pemanggilan**

```json
{
  "tool": "prod_run_summary",
  "args": {
    "status": "active",
    "machineId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek ringkasan {jumlah run aktif/batal, qty input, qty output utama, qty produk samping, >"
}
```

**Isi hasil:** Objek ringkasan {jumlah run aktif/batal, qty input, qty output utama, qty produk samping, yield, satuan}.

**Tool terkait:** [`prod_run_list`](#prod_run_list)

### prod_run_update

**Ringkasan:** Mengedit Data Produksi yang SUDAH diposting (bukan draft): membatalkan efek lama lalu menerapkan ulang dengan nomor run yang sama dan jurnal revisi JV-<runNo>-R<n>. Untuk peran tanpa approval.bypass, tidak langsung dieksekusi melainkan diantrekan sebagai ApprovalRequest 'ProductionRunEdit' (202). HPP atau harga hasil utama yang diketik di bawah hitungan sistem juga menunggu persetujuan (202) bagi pemegang approval.bypass, kecuali ia sendiri berperan penyetujunya (Super Admin atau aturan ProductionRunHpp).

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak, kecuali persetujuan dokumennya (baris berikut)
- **Persetujuan dokumen, juga di level Langsung:** oleh peran tanpa `approval.bypass`; juga oleh pemegangnya bila HPP atau harga hasil utama diketik di bawah hitungan sistem dan ia bukan penyetujunya. Jawabannya 202 `pendingApproval`, dan belum ada yang tercatat sampai disetujui.
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `production` / `edit`)
- **Catatan akses:** Peran tanpa capability approval.bypass hanya mengantrekan permintaan ubah; satu pengajuan Pending per run (409 bila sudah ada).
- **Handler:** `PUT /api/inventory/production-runs/:id` (src/routes/inventory/productionRuns.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID production run yang diubah. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `warehouseId` | body | `uuid` | tidak | the legacy default-warehouse fallback so user is explicit per run. |
| `consignmentOwnerId` | body | `uuid` | tidak | ID Customer untuk jasa olah barang titipannya. Bahan titipan ditulis sebagai barang titipan Customer itu (inv_items_list ownerId), hasil ditulis sebagai barang biasa; tanpa unitPrice hasil, NRV, dan hppOverride. Tidak dikirim = Customer tersimpan tetap; null = dikosongkan. |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `referenceType` | body | `string` | tidak |  |
| `referenceId` | body | `string` | tidak |  |
| `referenceNumber` | body | `string` | tidak |  |
| `inputs` | body | `array<object>` | ya | Baris input baru (menggantikan semua baris lama). |
| `inputs[].itemId` | body | `string` | ya |  |
| `inputs[].quantity` | body | `number` | ya |  |
| `inputs[].sourceMovementId` | body | `uuid` | tidak | Batch masuk asal input (penelusuran qty saja; nilai input dari buku nilai persediaan, bukan biaya batch). Batch harus ada di gudang produksi dan sisanya cukup untuk semua baris yang memakainya; mengubah tetap boleh memakai batch lama run itu. |
| `inputs[].batchUnitCost` | body | `number` | tidak | Diabaikan (hanya agar draft lama tetap valid); jangan dikirim. Biaya bahan dihitung server. |
| `outputs` | body | `array<object>` | ya | Baris output baru (menggantikan semua baris lama). |
| `outputs[].itemId` | body | `string` | ya |  |
| `outputs[].quantity` | body | `number` | ya |  |
| `outputs[].unitPrice` | body | `number` | tidak |  |
| `outputs[].isByProduct` | body | `boolean` | tidak |  |
| `costs` | body | `array<object>` | tidak | Komponen biaya konversi untuk menghitung HPP; tidak menjurnal sendiri. Baris dengan standardId memakai tarif (defaultRate), costSide, dan basis dari standar biaya aktif gudang produksi (atau semua gudang): rate/costSide/basis yang dikirim diabaikan. Baris tanpa standardId (ad-hoc) hanya untuk pemegang production.cost_adhoc dan dicatat di jejak audit. Perubahan: baris yang dikirim kembali persis seperti tersimpan mempertahankan tarif tersimpannya. |
| `costs[].standardId` | body | `uuid` | tidak | Standar biaya produksi (master). Bila diisi, tarif, costSide, dan basis diambil dari standar itu. |
| `costs[].description` | body | `string` | ya |  |
| `costs[].costSide` | body | enum: `InputSide`, `OutputSide` | ya |  |
| `costs[].basis` | body | enum: `InputQty`, `OutputQty`, `Fixed` | ya |  |
| `costs[].rate` | body | `number` | ya | Diabaikan bila standardId diisi (tarif dari standar). Tanpa standardId: tarif ad-hoc, butuh production.cost_adhoc. |
| `costs[].costAccountId` | body | `uuid` | tidak |  |
| `hppOverride` | body | `number` | tidak | Opsional: HPP manual per satuan output utama (>= 0), paling tinggi sebesar HPP hitungan sistem (biaya bahan + konversi − NRV produk samping, dibagi qty hasil utama); di atasnya ditolak 400 PRODUCTION_HPP_ABOVE_COST. Selisih di bawah hitungan dijurnal DR akun terpetakan PRODUCTION_VARIANCE. Butuh capability production.hpp_override dan hppOverrideReason. |
| `hppOverrideReason` | body | `string` | tidak | Alasan HPP manual atau harga hasil utama yang diketik (minimal 10, maksimal 500 karakter); wajib bila hppOverride diisi atau ada harga output utama > 0. Perubahan yang mengirim kembali HPP manual dan harga persis seperti tersimpan memakai alasan tersimpan. |
| `processIds` | body | `array<uuid>` | tidak | Optional + order-insensitive (multiselect). Empty array = unspecified. |
| `plannedStart` | body | `date` | tidak | B2 multi-mesin: jendela shift standar (planned production time) & istirahat. |
| `plannedEnd` | body | `date` | tidak |  |
| `breakStart` | body | `date` | tidak |  |
| `breakEnd` | body | `date` | tidak |  |
| `runMachines` | body | `array<object>` | tidak | Mesin paralel dalam run; OEE dihitung per mesin + agregat line. |
| `runMachines[].machineId` | body | `uuid` | ya |  |
| `runMachines[].startAt` | body | `date` | tidak |  |
| `runMachines[].endAt` | body | `date` | tidak |  |
| `shift` | body | `string` | tidak | "1" \| "2" \| "3" |
| `shiftLead` | body | `string` | tidak | kepala shift (teks bebas) |
| `manpowerCount` | body | `number` | tidak |  |
| `goodQty` | body | `number` | tidak | LEGACY — diabaikan |
| `rejectQty` | body | `number` | tidak | LEGACY — diabaikan |
| `downtimes` | body | `array<object>` | tidak |  |
| `downtimes[].machineId` | body | `uuid` | tidak |  |
| `downtimes[].category` | body | `string` | ya |  |
| `downtimes[].reason` | body | `string` | tidak |  |
| `downtimes[].durationMin` | body | `number` | ya |  |
| `machineId` | body | `uuid` | tidak | tidak lagi dipakai untuk compute OEE. |
| `startAt` | body | `date` | tidak |  |
| `endAt` | body | `date` | tidak |  |
| `allowNegativeStock` | body | `boolean` | tidak | Use case: backdated production input where sales already reduced stock. |
| `negativeStockReason` | body | `string` | tidak | Disimpan ke audit log + ditampilkan di Dasbor "Stok Minus Aktif". |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["consignmentOwnerId"]`): `consignmentOwnerId`

**Contoh pemanggilan**

```json
{
  "tool": "prod_run_update",
  "args": {
    "id": "<id>",
    "date": "2026-01-31",
    "inputs": [
      {
        "itemId": "<id>",
        "quantity": 1
      }
    ],
    "outputs": [
      {
        "itemId": "<id>",
        "quantity": 1
      }
    ]
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah Data Produksi <id>. Stok, HPP rata-rata, dan jurnalnya ikut berubah"
}
```

**Isi hasil:** Bypass: run hasil perubahan (200). Non-bypass: 202 {pendingApproval, request}.

**Efek pembukuan/stok:** Cabang bypass (Admin): stok input/output lama dibalik persis sebesar nilainya di buku nilai persediaan, dengan koreksi nilai otomatis (true-up) bila barangnya sudah keluar sejak run diposting: jurnal JV-YYYYMM-NNNN bertanggal hari perubahan, Persediaan lawan COGS, tidak ikut dibatalkan ubah berikutnya; jurnal lama dibatalkan, stok & jurnal baru diposting (input dinilai dari buku nilai) (JV-<runNo>-R<n>: DR persediaan output / CR persediaan input; CR akun terpetakan PRODUCTION_CONVERSION (bawaan 5.12 Biaya Konversi Dibebankan) sebesar total biaya konversi, DR akun terpetakan PRODUCTION_VARIANCE untuk kekurangan HPP manual/harga diketik, sisa pembulatan CR/DR akun terpetakan COGS); output diterima ulang pada hari perubahan, jadi bila barangnya sudah keluar, rata-rata baru mengikuti buku sesudah true-up. Perubahan yang hanya mengubah header (mesin, shift, catatan, waktu OEE, proses) tanpa mengubah tanggal, gudang, baris input/output, harga, biaya, hppOverride, atau alasannya tidak membalik apa pun: stok, nilai, dan jurnal JV-<runNo> tetap, hanya header dan OEE yang disimpan. Setiap ubah menyalin header run dan baris lama yang diganti (bahan/hasil, biaya, proses, downtime, mesin; ubah header hanya proses dan OEE) ke arsip revisi document_revisions (hanya-tambah) sebelum dihapus. Cabang non-bypass: hanya membuat ApprovalRequest ProductionRunEdit (belum ada efek) - efek terjadi saat disetujui.

**Teks konfirmasi:** Ubah Data Produksi {id}. Stok, HPP rata-rata, dan jurnalnya ikut berubah

**Prasyarat**

- Run belum dibatalkan.
- Bila allowNegativeStock=true: capability inventory.negative_stock.
- Tahun buku tanggal lama dan tanggal baru masih terbuka.

**Error umum**

- 409: sudah ada pengajuan perubahan Pending untuk run ini
- 400: stok tidak cukup / run sudah dibatalkan
- 403: tidak berwenang mengizinkan stok minus
- 400 PERIOD_CLOSED: tanggal lama atau baru di tahun buku tertutup; ditolak saat diajukan dan saat disetujui (pengajuan tetap Pending)
- 400 FISCAL_YEAR_MISSING: tanggal baru tidak punya tahun buku
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 JOURNAL_ALREADY_REVERSED: salah satu jurnal run sudah dibalik dengan jurnal lain; periksa/batalkan jurnal pembaliknya dulu, tidak ada yang berubah (juga saat disetujui; pengajuan tetap Pending)
- 400 MOVEMENT_SOURCE_BATCH_INVALID: batch sumber input ke-N tidak ditemukan, milik item lain, sudah dibatalkan, atau bukan stok masuk; pilih batch masuk aktif item yang sama (juga saat disetujui; pengajuan tetap Pending)
- 400 ACCOUNT_INACTIVE / ACCOUNT_GROUP: akun persediaan item (atau akun INVENTORY bawaan), akun COGS, akun PRODUCTION_CONVERSION, atau akun PRODUCTION_VARIANCE yang dipakai jurnal revisi tidak aktif atau akun grup; aktifkan akun, ganti akun item, atau petakan peran ke akun detail di Akun Sistem (juga saat disetujui; pengajuan tetap Pending)
- 400 PRODUCTION_OUTPUT_USED: output run ini sudah dipilih sebagai batch (sourceMovementId) oleh dokumen lain yang aktif; pesan menyebut nomor dokumennya, batalkan dokumen itu dulu (juga saat disetujui; pengajuan tetap Pending)
- 409 TRUE_UP_PRE_BASELINE: mutasi stok run ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; ubah ditolak, koreksi nilainya lewat jurnal manual akuntan (juga saat disetujui; pengajuan tetap Pending)
- 409 TRUE_UP_UNEXPLAINED: riwayat mutasi stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa mutasi run ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan (juga saat disetujui; pengajuan tetap Pending)
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari perubahan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembalikan butuh koreksi nilai
- 409 REVERSAL_NEEDS_TRUE_UP: penyelesaian HPP menyusul lama (antrean COGS backfill) yang dipicu run ini tidak bisa dibalik otomatis (jurnalnya dari sebelum buku nilai, atau barang item itu sudah keluar sesudahnya); koreksi lewat jurnal akuntan (juga saat disetujui; pengajuan tetap Pending)
- 400 PRODUCTION_COST_STANDARD_INVALID: baris biaya menyebut standardId yang tidak ada, tidak aktif, milik gudang lain, atau khusus item yang tidak ada di run (InputSide: item input; OutputSide: hasil utama); pilih standar aktif lewat daftar standar biaya produksi (juga saat disetujui, dengan hak penyetuju; pengajuan tetap Pending)
- 403 PRODUCTION_COST_ADHOC_FORBIDDEN: baris biaya tanpa standardId (ad-hoc) butuh capability production.cost_adhoc (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; pakai standar biaya (juga saat disetujui, dengan hak penyetuju; pengajuan tetap Pending)
- 400 PRODUCTION_HPP_REASON_REQUIRED: hppOverride atau harga output utama diketik tanpa hppOverrideReason minimal 10 karakter
- 403 PRODUCTION_HPP_OVERRIDE_FORBIDDEN: hppOverride atau harga output utama diketik butuh capability production.hpp_override (bawaan hanya Admin) pada pengguna yang menyimpan, mengajukan, atau memposting; kosongkan agar dihitung sistem
- 400 PRODUCTION_HPP_ABOVE_COST: hppOverride di atas HPP hitungan sistem; HPP manual hanya boleh sama atau lebih rendah
- 400 PRODUCTION_PRICE_ABOVE_COST: total nilai harga output utama yang diketik melebihi biaya produksi dikurangi NRV produk samping
- 400 PRODUCTION_NRV_ABOVE_COST: NRV produk samping melebihi total biaya produksi (bahan + konversi); turunkan NRV
- 400 ACCOUNT_MAPPING_MISSING: peran PRODUCTION_VARIANCE belum dipetakan di Akun Sistem padahal run punya varians (HPP manual atau harga diketik di bawah hitungan); minta akuntan memetakannya
- 400 CONSIGNMENT_OWNER_INVALID / CONSIGNMENT_INPUT_REQUIRED / CONSIGNMENT_PRICE_NOT_ALLOWED / ITEM_CONSIGNED: Customer bukan Customer aktif, tidak ada bahan titipannya, ada harga atau HPP yang diketik, atau barang titipan dipakai tanpa Customer pemiliknya
- 400 HPP_VARIANCE_CHANGED / HPP_APPROVAL_REQUIRED: hanya saat disetujui; selisih HPP membesar sejak diajukan (tolak lalu ajukan lagi), atau penyetujunya tidak berperan untuk HPP di bawah hitungan

**Tool terkait:** [`prod_run_get`](#prod_run_get), [`prod_run_cancel`](#prod_run_cancel)

