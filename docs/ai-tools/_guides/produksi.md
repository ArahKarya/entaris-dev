Toolset **produksi** memberi AIRA akses ke proses produksi pabrik: input produksi (selalu berupa DRAFT dahulu), posting menjadi Data Produksi (production run) yang menggerakkan stok/HPP rata-rata/jurnal, ubah dan pembatalan run, master mesin, proses, dan standar biaya konversi, serta dasbor produksi (yield, OEE). Tool baca otomatis; membuat/ubah/buang draft berstatus Draft (tidak berefek ke stok/jurnal); memposting, mengedit, atau membatalkan run adalah `critical`.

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
