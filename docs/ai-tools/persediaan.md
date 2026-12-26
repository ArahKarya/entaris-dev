# Toolset: Persediaan (`persediaan`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan edit manual. Panduan alur: `docs/ai-tools/_guides/`.

43 tool (read 23, write 10, critical 10)

## Tujuan

Toolset **persediaan** memberi AIRA kemampuan membaca dan mengubah data stok: master item, gudang, kartu stok (pergerakan stok, juga kartu stok bernilai per item `inv_item_stock_card`), transfer antar gudang, stok opname, serta dashboard persediaan. Semua pembacaan aman dipanggil otomatis; setiap tool yang mengubah stok atau jurnal diklasifikasikan `critical` karena efeknya langsung (tidak ada tahap draft pada pergerakan stok dan transfer; `opn_create` juga langsung final, hitungan opname yang belum selesai disimpan sebagai draf lewat `opn_draft_*`).

## ALUR BISNIS

### Alur bisnis

Persediaan dicatat di tiga lapis:

| Lapis | Tabel (konsep) | Isi |
|-------|----------------|-----|
| Master item | `InventoryItem` | kode, nama, satuan, kategori, `minimumStock`, `averageCost` (WAC/HPP), `currentStock` (total semua gudang, denormalisasi), `accountId` (akun persediaan, kosong = 1.4.0) |
| Saldo per gudang | `InventoryStock` (item x gudang) | `currentStock` per gudang. Biaya (WAC) tetap satu angka per item untuk semua gudang. |
| Kartu stok | `StockMovement` (nomor `SM-...`) | tiap perubahan stok: jenis `In`, `Out`, `AdjustmentIn`, `AdjustmentOut`, `TransferIn`, `TransferOut`; `quantity`, `unitCost`, `totalValue`, `referenceType/Id` (dokumen asal), `isCancelled`, `journalEntryId` |

Sumber pergerakan stok (siapa yang menghasilkan SM):

1. **Pembelian**: STT/BPB (penerimaan barang) = stok masuk + akrual hutang. Invoice Pembelian tidak menambah stok; ia hanya bisa mengoreksi nilainya (lihat toolset pembelian).
2. **Penjualan**: Surat Jalan (DO) / Invoice penjualan = stok keluar (HPP/COGS memakai `unitCost` yang terkunci).
3. **Produksi**: `ProductionRun` = bahan input keluar, produk output masuk (lihat toolset produksi).
4. **Manual** (`inv_mov_create`): koreksi dan pemakaian lain. Stok awal diimpor orang di halaman Persediaan, bukan lewat tool.
5. **Transfer antar gudang** (`stf_create`): `TransferOut` + `TransferIn` berpasangan.
6. **Stok opname** (`opn_system_stock` lalu `opn_create`): penyesuaian selisih fisik vs stok sistem per tanggal opname, satu gudang per sesi.

Pergerakan yang lahir dari dokumen lain (STT/GoodsReceipt, ProductionRun) **tidak boleh diedit/dibatalkan per baris** lewat `inv_mov_update` / `inv_mov_cancel`; koreksi dilakukan di dokumen sumbernya.

Status dokumen:
- **Transfer stok**: `Submitted` (langsung saat dibuat) -> `Cancelled`. Enum `DocumentStatus` memang punya `Draft`, tetapi API tidak membuat draft transfer.
- **Stok opname**: `Submitted` (langsung final saat dibuat) -> `Cancelled`. `Draft` ada di enum, tetapi pembuatan lewat API sekali jalan; bila ada sesi `Draft` lama, pembuatan baru ditolak.
- **Draf opname** (`DSO-...`, terpisah dari `StockOpname`): `Draft` (terbuka) -> `Posted` (menjadi satu stok opname `SO-...`, tidak bisa dibuka lagi) atau `Discarded` (dibuang, bisa dibuka lagi). Selama belum diposting tidak menyentuh stok, jurnal, atau nomor `SO`, dan tidak menghalangi opname di gudang mana pun.
- **Pergerakan stok**: aktif atau `isCancelled=true` (tidak ada status Draft).
- **Gudang/Item**: `isActive` true/false; gudang punya satu `isDefault`.

### Aturan posting

Kunci ringkas: **stok bergerak = SM**, **jurnal hanya bila ada nilai uang yang berpindah akun**.

| Tool | Efek stok | Efek GL | Efek WAC |
|------|-----------|---------|----------|
| `inv_mov_create` In/AdjustmentIn | + qty (gudang & total) | DR Persediaan (akun item / 1.4.0) / CR akun lawan (wajib); `unitCost` wajib > 0 (`MANUAL_IN_ZERO_COST`), akun lawan wajib (`OFFSET_REQUIRED`) | dihitung ulang: `(stok x WAC lama + qty x unitCost) / (stok + qty)` |
| `inv_mov_create` Out/AdjustmentOut | - qty (ditolak `STOCK_INSUFFICIENT` bila stok gudang < qty) | DR akun lawan (default Selisih Persediaan, role `INVENTORY_VARIANCE`) / CR Persediaan sebesar qty x WAC item; `unitCost` dari input diabaikan | tidak berubah |
| `inv_mov_update` | batal lama + buat baru | jurnal lama dibatalkan, jurnal baru diposting; bila barangnya sudah keluar sesudahnya, satu jurnal koreksi nilai (Persediaan lawan COGS) | baris lama dibalik sebesar nilainya di buku nilai (dengan koreksi nilai bila barangnya sudah keluar), baris baru diposting; COGS backfill diselesaikan ulang |
| `inv_mov_cancel` | dibalik | jurnal terkait Cancelled, saldo akun dikurangi per baris jurnal; bila barangnya sudah keluar sesudahnya, satu jurnal koreksi nilai (Persediaan lawan COGS) | baris dibalik sebesar nilainya di buku nilai (dengan koreksi nilai bila barangnya sudah keluar); COGS backfill dibalik |
| `stf_create` | - qty gudang asal, + qty gudang tujuan; total item tetap | **tidak ada** (akun persediaan sama, net nol) | tidak berubah |
| `stf_cancel` | dibalik | tidak ada | tidak berubah |
| `opn_create` | disesuaikan = stok aktual - stok sistem gudang per tanggal opname, bertanggal opname | lewat jalur posting bersama (`JV-<nomor opname>`, sumber Dokumen sistem): surplus DR Persediaan / CR Selisih Persediaan (role `INVENTORY_VARIANCE`, wajib akun rinci tersendiri) sebesar qty x rata-rata; defisit DR Selisih Persediaan / CR Persediaan sebesar nilai dari buku nilai persediaan | surplus ikut rata-rata; tidak ada revaluasi lewat opname (`unitCost` ditolak) |
| `opn_draft_post` | sama dengan `opn_create` untuk isi draf yang sama | sama dengan `opn_create` | sama dengan `opn_create` |
| `opn_cancel` | dibalik | jurnal `JV-<nomor opname>` Cancelled; bila barang item sudah keluar sejak opname, jurnal koreksi nilai DR/CR Persediaan lawan HPP bertanggal hari pembatalan | semua baris opname dibalik persis sebesar nilainya, lalu koreksi nilai (true-up) dan sapu sisa nilai saat stok 0 ke HPP; `OPNAME_LEGACY_REVALUATION` untuk opname lama yang revaluasinya dijurnal tanpa baris `Revaluation` |

Aturan wajib:
- Setiap jurnal harus seimbang (debit = kredit); sistem menjaga ini, AIRA tidak perlu menghitung manual.
- Tanggal transaksi harus jatuh di **tahun fiskal yang belum ditutup** (jika tidak: 400 "Tidak ada tahun fiskal aktif").
- Nilai uang dibulatkan 2 desimal; kuantitas sampai 3 desimal.
- Akun sistem 1.4.0 (Persediaan Umum) dan 3.1 (Ekuitas Saldo Awal) tidak boleh diubah (lihat CLAUDE.md).

### Master barang dan gudang

- `inv_item_create` membuat barang (kode unik, stok 0, tanpa jurnal); cari dulu dengan `inv_items_list` supaya tidak ganda. `wh_create` membuat gudang; `isDefault` true melepas gudang default yang lama.
- `stf_mark_printed` hanya mengisi tanda sudah dicetak pada Surat Jalan Antar Gudang.

### Persetujuan

- Modul persediaan **tidak** memakai antrian `ApprovalRequest` (`needsApproval`) untuk pergerakan manual, transfer, maupun opname; keamanannya lewat izin RBAC modul (`inventory`, `stock_transfer`, `stock_opname`) dan capability.
- Capability yang relevan: `doc.cancel` (wajib untuk `inv_mov_update`, `inv_mov_cancel`, `stf_cancel`, `opn_cancel`, `wh_delete`), `inventory.negative_stock` (izin melewati validasi stok minus; dipakai di produksi/penjualan, bukan di pergerakan manual).
- Lewat AIRA, tool `critical` di toolset ini menunggu persetujuan manusia di level Standar dan dijalankan langsung di level Langsung.
- `stf_cancel` ditolak bila stok gudang tujuan kurang dari qty transfer (`TRANSFER_CANCEL_INSUFFICIENT_STOCK`), atau batch-nya sudah dipakai transaksi lain.

### Jebakan umum

1. **Stok total vs per gudang**. `inv_items_list` tanpa `warehouseId` menampilkan total semua gudang; dengan `warehouseId` menampilkan saldo gudang itu (0 bila tak ada baris). Jangan menjumlah ulang sendiri.
2. **Harga stok masuk dan keluar**. Stok masuk manual (`In`, `AdjustmentIn`, termasuk "barang ditemukan") wajib `unitCost` > 0 (`MANUAL_IN_ZERO_COST`). Stok keluar (`Out`, `AdjustmentOut`) selalu dinilai dari nilai persediaan item saat disimpan (bagian nilai sebanding qty, sisa penuh bila stok habis); `unitCost` yang dikirim diabaikan, jadi jangan menjanjikan nilai lain kepada user. Stok awal diisi lewat impor stok awal dan dijurnal sebesar nilai yang sama.
3. **Akun lawan**. Stok masuk wajib `offsetAccountId` (`OFFSET_REQUIRED`); tidak ada lagi default Ekuitas Saldo Awal 3.1. Stok keluar tanpa akun lawan dibukukan ke akun Selisih Persediaan (role `INVENTORY_VARIANCE`); selama role itu dipetakan ke akun grup atau ke akun yang sama dengan akun Pembulatan, sistem menolak (`INVENTORY_VARIANCE_UNSAFE`) dan Pemeriksaan Sistem memberi peringatan "Akun Selisih Persediaan tersendiri". Akun lawan yang ditolak: 3.1 Ekuitas Saldo Awal, akun kontrol (piutang, hutang, uang muka, persediaan, hutang belum ditagih), aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, hutang reimburse karyawan, akun pajak, akun grup, akun nonaktif, dan akun di kelompok persediaan (`STOCK_OFFSET_INVENTORY`).
4. **Edit = batal + buat ulang**. `inv_mov_update` bukan edit draft; pergerakan lama dibatalkan, pergerakan baru bernomor SM baru (id baru di respons), dan jurnal lama berstatus Cancelled. Edit dan batal mutasi manual (`inv_mov_update`, `inv_mov_cancel`), seperti pembatalan dokumen (`gr_cancel`, `do_cancel`, `sret_cancel`, `si_cancel`, `pi_cancel`), mengoreksi nilainya otomatis (true-up): satu jurnal per gerakan yang dibalik, bertanggal hari pembatalan (periodenya harus terbuka), Persediaan item lawan COGS; sisa nilai saat stok jadi 0 ikut disapu ke COGS. Mutasi masuk ke stok minus menyelesaikan stok minus itu pada harga masuknya (jurnal otomatis HPP lawan Persediaan, baris Revaluation "Penyelesaian Stok Minus" yang tidak bisa diedit atau dibatalkan per baris); mutasi keluar melewati 0 untuk item yang belum pernah punya harga ditolak `NEGATIVE_STOCK_NO_COST`.
5. **Transfer langsung berlaku**. `stf_create` tidak punya draft; kesalahan harus diperbaiki dengan `stf_cancel` lalu buat ulang. `stf_update` hanya mengubah metadata cetak (mobil, supir, penerima, catatan).
6. **Opname langsung final, hanya baris yang diubah**. `opn_create` memposting penyesuaian dan jurnal saat itu juga. Gudang wajib. Ambil stok sistem per tanggal lewat `opn_system_stock` tepat sebelum posting, lalu kirim hanya baris yang diubah dengan `expectedSystemStock` = angka itu. Bila stok berubah sejak diambil, `opn_create` ditolak `409 OPNAME_STOCK_CHANGED` dengan daftar barisnya: ambil ulang dan periksa lagi, jangan menebak. Stok aktual negatif ditolak.
7. **Opname bukan revaluasi**. `unitCost` pada baris opname ditolak (400); penurunan nilai persediaan akan menjadi dokumen tersendiri. Opname bertanggal mundur membandingkan stok per tanggal itu (STT sesudahnya tidak mengganggu), tetapi defisitnya diambil dari stok gudang saat ini.
8. **Pembatalan butuh stok di gudangnya**. `inv_mov_cancel`/`inv_mov_update` untuk pergerakan masuk, `opn_cancel` untuk surplus, dan `gr_cancel` ditolak (`STOCK_INSUFFICIENT` / `GR_CANCEL_INSUFFICIENT_STOCK`) bila stok **di gudang mutasi itu** tidak cukup untuk dibalik; stok di gudang lain tidak dihitung. Baris item yang sama dalam satu dokumen dijumlah (juga di `stf_create`). Mutasi lama tanpa gudang dicek terhadap total item.
9. **Stok sedang diproses (`STOCK_BUSY`, 409)**. Transaksi stok atas item yang sama berjalan berurutan; bila menunggu lebih dari 5 detik, permintaan ditolak tanpa perubahan apa pun. Ulangi sebentar lagi, jangan ubah isinya.
10. **Hapus master**. `inv_item_delete` menghapus permanen item yang belum pernah punya mutasi stok, dan ditolak `ITEM_HAS_MOVEMENTS` bila item pernah punya mutasi (termasuk yang dibatalkan; riwayat stok tidak dihapus) atau ditolak bila dipakai invoice; nonaktifkan item itu (`inv_item_update isActive=false`). `wh_delete` ditolak untuk gudang default/bersaldo/berriwayat; nonaktifkan saja (`wh_update isActive=false`).
11. **Stok dan nilai per tanggal**. `wh_stock_snapshot` dan `inv_item_stock_card` membaca nilai dari buku nilai persediaan per tanggal itu, bukan rata-rata hari ini: stok 30 Jun tetap bernilai seperti pada 30 Jun walau rata-ratanya naik sesudahnya. Nilai dicatat per item; nilai per gudang di snapshot adalah porsi kuantitasnya, jadi kartu stok per gudang tidak punya saldo nilai. Untuk tanggal sebelum nilai awal buku nilai item, nilainya `null` (`valueStatus` `VALUATION_BEFORE_BASELINE`, `valueAvailableFrom`): sampaikan bahwa nilainya tidak tersedia, jangan menghitung sendiri dari rata-rata; kuantitasnya tetap tepat.
12. **Batch**. `inv_item_batches` melacak pemakaian yang tertaut `sourceMovementId`; stok yang keluar tanpa tautan (SJ, Stok Keluar manual) dikurangkan dari batch tertua, sehingga total sisa batch tidak melebihi stok gudang. Produksi memakai aturan sisa yang sama.
13. **Data referensi terbuka**. GET items, gudang tidak butuh izin khusus (semua user login boleh membaca) sehingga tool `read` untuk master tersedia bagi semua role; hanya penulisan butuh `edit`. Pengecualian: kartu stok bernilai (`inv_item_stock_card`) adalah riwayat pergerakan, jadi butuh izin lihat modul `inventory` seperti `inv_mov_list`.
14. **Stok minus** (hasil penjualan/produksi dengan bypass) dipantau di dashboard "Stok Minus Aktif"; COGS penjualan yang tertunda diselesaikan otomatis (COGS backfill) ketika stok masuk berikutnya tercatat.
15. **Draf opname untuk hitungan bertahap**. StaffProduksi boleh mengisi dan mengubah draf (modul `stock_opname_draft`), tetapi tidak mempostingnya: posting tetap di tangan yang berhak atas stok opname. Draf yang sama terbuka di layar Stok Opname, tab Draf: user bisa melanjutkannya di sana dan sebaliknya. Ambil angka sistem lewat `opn_system_stock`, simpan baris yang sudah dihitung dengan `opn_draft_create`, lalu tambah atau perbaiki baris lewat `opn_draft_update` dengan `versi` terakhir. `OPNAME_DRAFT_EXISTS`: gudang itu sudah punya draf, lanjutkan yang ada (`opn_draft_list` dengan `warehouseId`), jangan membuangnya untuk membuat yang baru. `OPNAME_DRAFT_CHANGED`: orang lain mengubahnya, baca ulang lalu kirim hanya perubahan Anda. Baris `berubah` berarti stok sistem bergerak sesudah barang dihitung: laporkan nilai lama dan barunya, dan tanyakan apakah hitungan fisiknya masih benar atau perlu dihitung ulang; jangan mengganti `actualStock` sendiri. Lalu simpan jawabannya: `opn_draft_recheck` dengan `systemStock` yang baru bila hitungannya masih benar, `opn_draft_update` bila dihitung ulang. Bila hitungan selesai, baca semua halaman `opn_draft_get`: jumlah baris yang Anda terima harus sama dengan `jumlahBaris` pada satu `versi` yang sama, dan `jumlahBerubah` 0. Memastikan hitungan tidak mengganti `diubahOleh`: hitungan itu tetap atas nama yang menghitungnya. Bila ada baris yang `diubahOleh`-nya bukan user Anda, atau `riwayat` memuat baris yang dihapus atau tanggal yang diganti orang lain, sebutkan nama orang, item, dan angkanya, lalu minta user memastikannya sebelum diposting: opname itu tercatat atas nama user. Sesudah itu posting dengan `opn_draft_post` dan `versi` itu; jangan mengirim ulang barisnya lewat `opn_create`, karena drafnya lalu tetap terbuka dengan hitungan yang sudah tercatat, dan menghalangi draf baru di gudang itu. `OPNAME_DRAFT_RECHECK_REQUIRED`: belum ada yang diposting dan draf tetap terbuka; tanyakan baris di `items` seperti di atas, lalu posting versi yang baru. `OPNAME_DRAFT_CHANGED` saat memposting: draf berubah sesudah dibaca; sampaikan isi `perubahan` ke user dulu. Bila postingnya menunggu persetujuan, jangan mengubah draf itu: versi yang diajukan tidak akan bisa disetujui lagi, dan yang baru harus diajukan dengan `menggantikan` berisi `approvalId` yang lama. `opn_draft_discard` hanya untuk draf yang memang tidak dipakai; bila keliru, buka lagi dengan `bukaLagi: true`. Baris yang terlanjur dihapus atau tertimpa dikembalikan dengan `kembalikanVersi` (versinya ada di `riwayat`); perubahan yang dibuat sesudah versi itu ikut mundur.

### Peta istilah

| Istilah bisnis | Padanan sistem |
|----------------|----------------|
| Barang / item / bahan / produk | `InventoryItem` (kode, nama, satuan) |
| Gudang | `Warehouse` (kode, `isDefault`) |
| Kartu stok / mutasi stok | `StockMovement` (nomor `SM-...`) |
| Stok masuk / keluar | movementType `In` / `Out` |
| Penyesuaian stok | `AdjustmentIn` / `AdjustmentOut` |
| Transfer / mutasi antar gudang / SJG (Surat Jalan Antar Gudang) | `StockTransfer` (`TransferOut` + `TransferIn`) |
| Stok opname / hitung fisik | `StockOpname` (nomor `SO-...`; jangan tertukar dengan Sales Order) |
| Selisih opname | `difference` = stok aktual - stok sistem per tanggal opname; akun Selisih Persediaan (6.38) |
| HPP / harga pokok rata-rata / WAC | `averageCost` (Weighted Average Cost, satu angka per item) |
| Nilai persediaan | stok x `averageCost` |
| Stok minimum / stok rendah | `minimumStock`; status stok `low` / `out` / `ok` |
| Batch / lot | pergerakan masuk aktif + sisa tersedia (`inv_item_batches`) |
| Akun persediaan umum | 1.4.0 |
| Draf opname / hitungan belum selesai | `StockOpnameDraft` (nomor `DSO-...`) |
| Tahun fiskal terbuka | `FiscalYear.isClosed=false` yang mencakup tanggal transaksi |
| Bypass stok minus | capability `inventory.negative_stock` |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`inv_dash_by_category`](#inv_dash_by_category) | read | - | `GET /api/inventory/dashboard/by-category` |
| [`inv_dash_metrics`](#inv_dash_metrics) | read | - | `GET /api/inventory/dashboard/metrics` |
| [`inv_dash_movement_trend`](#inv_dash_movement_trend) | read | - | `GET /api/inventory/dashboard/movement-trend` |
| [`inv_dash_recent_movements`](#inv_dash_recent_movements) | read | - | `GET /api/inventory/dashboard/recent-movements` |
| [`inv_dash_stock_value`](#inv_dash_stock_value) | read | - | `GET /api/inventory/dashboard/stock-value` |
| [`inv_dash_top_items`](#inv_dash_top_items) | read | - | `GET /api/inventory/dashboard/top-items` |
| [`inv_item_batches`](#inv_item_batches) | read | - | `GET /api/inventory/items/:id/batches` |
| [`inv_item_create`](#inv_item_create) | write | tidak | `POST /api/inventory/items` |
| [`inv_item_delete`](#inv_item_delete) | critical | tidak | `DELETE /api/inventory/items/:id` |
| [`inv_item_stock_card`](#inv_item_stock_card) | read | - | `GET /api/inventory/items/:id/stock-card` |
| [`inv_item_update`](#inv_item_update) | write | tidak | `PUT /api/inventory/items/:id` |
| [`inv_items_list`](#inv_items_list) | read | - | `GET /api/inventory/items` |
| [`inv_items_summary`](#inv_items_summary) | read | - | `GET /api/inventory/items/summary` |
| [`inv_mov_cancel`](#inv_mov_cancel) | critical | tidak | `PUT /api/inventory/movements/:id/cancel` |
| [`inv_mov_create`](#inv_mov_create) | critical | tidak | `POST /api/inventory/movements` |
| [`inv_mov_get`](#inv_mov_get) | read | - | `GET /api/inventory/movements/:id` |
| [`inv_mov_list`](#inv_mov_list) | read | - | `GET /api/inventory/movements` |
| [`inv_mov_summary`](#inv_mov_summary) | read | - | `GET /api/inventory/movements/summary` |
| [`inv_mov_update`](#inv_mov_update) | critical | tidak | `PUT /api/inventory/movements/:id` |
| [`opn_cancel`](#opn_cancel) | critical | tidak | `PUT /api/stock-opname/:id/cancel` |
| [`opn_create`](#opn_create) | critical | tidak | `POST /api/stock-opname` |
| [`opn_draft_create`](#opn_draft_create) | write | ya | `POST /api/stock-opname/drafts` |
| [`opn_draft_discard`](#opn_draft_discard) | write | ya | `DELETE /api/stock-opname/drafts/:id` |
| [`opn_draft_get`](#opn_draft_get) | read | - | `GET /api/stock-opname/drafts/:id` |
| [`opn_draft_list`](#opn_draft_list) | read | - | `GET /api/stock-opname/drafts` |
| [`opn_draft_post`](#opn_draft_post) | critical | tidak | `POST /api/stock-opname/drafts/:id/post` |
| [`opn_draft_recheck`](#opn_draft_recheck) | write | ya | `POST /api/stock-opname/drafts/:id/recheck` |
| [`opn_draft_update`](#opn_draft_update) | write | ya | `PATCH /api/stock-opname/drafts/:id` |
| [`opn_get`](#opn_get) | read | - | `GET /api/stock-opname/:id` |
| [`opn_list`](#opn_list) | read | - | `GET /api/stock-opname` |
| [`opn_system_stock`](#opn_system_stock) | read | - | `GET /api/stock-opname/system-stock` |
| [`stf_cancel`](#stf_cancel) | critical | tidak | `PATCH /api/stock-transfers/:id/cancel` |
| [`stf_create`](#stf_create) | critical | tidak | `POST /api/stock-transfers` |
| [`stf_get`](#stf_get) | read | - | `GET /api/stock-transfers/:id` |
| [`stf_list`](#stf_list) | read | - | `GET /api/stock-transfers` |
| [`stf_mark_printed`](#stf_mark_printed) | write | tidak | `POST /api/stock-transfers/:id/mark-printed` |
| [`stf_update`](#stf_update) | write | tidak | `PATCH /api/stock-transfers/:id` |
| [`wh_create`](#wh_create) | write | tidak | `POST /api/warehouses` |
| [`wh_delete`](#wh_delete) | critical | tidak | `DELETE /api/warehouses/:id` |
| [`wh_get`](#wh_get) | read | - | `GET /api/warehouses/:id` |
| [`wh_list`](#wh_list) | read | - | `GET /api/warehouses` |
| [`wh_stock_snapshot`](#wh_stock_snapshot) | read | - | `GET /api/warehouses/stock-snapshot` |
| [`wh_update`](#wh_update) | write | tidak | `PUT /api/warehouses/:id` |

## Rincian tool

### inv_dash_by_category

**Ringkasan:** Distribusi stok per kategori: item aktif plus item nonaktif yang masih punya stok; jumlah item dan total kuantitas per kategori (item tanpa kategori dikelompokkan 'Lainnya'), urut dari kuantitas terbesar. Untuk NILAI rupiah per kategori gunakan inv_dash_stock_value.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/dashboard/by-category` (src/routes/inventory/dashboard.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "inv_dash_by_category",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array [{category, itemCount, totalQuantity}] terurut menurun menurut totalQuantity.>"
}
```

**Isi hasil:** Array [{category, itemCount, totalQuantity}] terurut menurun menurut totalQuantity.

**Tool terkait:** [`inv_dash_stock_value`](#inv_dash_stock_value)

### inv_dash_metrics

**Ringkasan:** Metrik ringkas persediaan: jumlah item, item aktif (aktif dan berstok), jumlah item stok rendah (di bawah stok minimum), jumlah mutasi stok bulan berjalan, dan total nilai persediaan operasional (stok x biaya rata-rata, BUKAN saldo buku besar) yang juga memuat item nonaktif yang masih punya stok; inactiveWithStock = jumlah item nonaktif itu. Menggantikan alias lama inv_low_stock yang menunjuk endpoint yang sama.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/dashboard/metrics` (src/routes/inventory/dashboard.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "inv_dash_metrics",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {totalItems, activeItems, lowStockCount, movementsThisMonth, inventoryValue, inactiv>"
}
```

**Isi hasil:** Objek {totalItems, activeItems, lowStockCount, movementsThisMonth, inventoryValue, inactiveWithStock}; inventoryValue memuat item nonaktif yang masih punya stok.

**Error umum**

- 500: gagal mengambil metrik gudang

**Tool terkait:** [`inv_dash_stock_value`](#inv_dash_stock_value), [`inv_items_list`](#inv_items_list)

### inv_dash_movement_trend

**Ringkasan:** Tren pergerakan stok 6 bulan terakhir (kuantitas masuk vs keluar per bulan: In, Out, AdjustmentIn, AdjustmentOut) untuk grafik dashboard persediaan. Transfer antargudang dan baris Revaluation (nilai saja) tidak dihitung.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/dashboard/movement-trend` (src/routes/inventory/dashboard.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "inv_dash_movement_trend",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Deret bulanan pergerakan stok masuk dan keluar (6 bulan terakhir).>"
}
```

**Isi hasil:** Deret bulanan pergerakan stok masuk dan keluar (6 bulan terakhir).

### inv_dash_recent_movements

**Ringkasan:** 10 pergerakan stok terbaru (nomor SM, item, jenis, kuantitas, nilai) untuk panel aktivitas dashboard. Untuk pencarian/filter gunakan inv_mov_list.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/dashboard/recent-movements` (src/routes/inventory/dashboard.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "inv_dash_recent_movements",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array 10 pergerakan stok terakhir.>"
}
```

**Isi hasil:** Array 10 pergerakan stok terakhir.

**Tool terkait:** [`inv_mov_list`](#inv_mov_list)

### inv_dash_stock_value

**Ringkasan:** Nilai persediaan operasional (kuantitas x biaya rata-rata; item aktif plus item nonaktif yang masih punya stok) dikelompokkan per kategori atau per gudang, lengkap dengan porsi persentase terhadap total.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/dashboard/stock-value` (src/routes/inventory/dashboard.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `groupBy` | query | enum: `category`, `warehouse` | ya | Pengelompokan: 'category' (per kategori item) atau 'warehouse' (per gudang, memakai saldo inventory_stocks). |

**Contoh pemanggilan**

```json
{
  "tool": "inv_dash_stock_value",
  "args": {
    "groupBy": "category"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {groupBy, total, groups:[{key, label, itemCount, value, share}]}.>"
}
```

**Isi hasil:** Objek {groupBy, total, groups:[{key, label, itemCount, value, share}]}.

**Error umum**

- 400: groupBy harus category atau warehouse

**Tool terkait:** [`inv_dash_by_category`](#inv_dash_by_category), [`inv_dash_top_items`](#inv_dash_top_items)

### inv_dash_top_items

**Ringkasan:** Semua item aktif, plus item nonaktif yang masih punya stok (isActive false), diurutkan menurut nilai stok (kuantitas x biaya rata-rata) dari terbesar. Berguna untuk melihat item yang menyerap modal persediaan terbanyak.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/dashboard/top-items` (src/routes/inventory/dashboard.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "inv_dash_top_items",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Array item dengan kuantitas, biaya rata-rata, dan nilai stok, terurut menurun menurut nila>"
}
```

**Isi hasil:** Array item dengan kuantitas, biaya rata-rata, dan nilai stok, terurut menurun menurut nilai.

**Tool terkait:** [`inv_dash_stock_value`](#inv_dash_stock_value)

### inv_item_batches

**Ringkasan:** Daftar batch stok masuk (pergerakan In/AdjustmentIn aktif) sebuah item beserta biaya satuan dan sisa tersedia per batch (qtyInbound dikurangi pemakaian yang tertaut via sourceMovementId: produksi, penjualan, transfer, penyesuaian keluar). Hanya batch dengan sisa > 0 yang dikembalikan. Dipakai memilih batch bahan baku pada input produksi.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Catatan akses:** GET terbuka untuk semua user login. Lewat AIRA butuh izin lihat modul inventory: jawabannya memuat stok dan HPP.
- **Handler:** `GET /api/inventory/items/:id/batches` (src/routes/inventory/items.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID item persediaan. |
| `warehouseId` | query | `string` | tidak | Opsional: batasi ke batch di satu gudang. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_item_batches",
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
  "data": "<Objek {data:[{id, movementNumber, date, qtyInbound, unitCost, qtyConsumed, qtyAvailable, s>"
}
```

**Isi hasil:** Objek {data:[{id, movementNumber, date, qtyInbound, unitCost, qtyConsumed, qtyAvailable, sourceType, sourceRef, sourceRefId}], item, currentStock}. Pemakaian yang tidak tertaut ke batch diserap berurutan sehingga total sisa batch dapat berbeda dari stok sebenarnya.

**Prasyarat**

- Item harus ada.

**Error umum**

- 404: item tidak ditemukan

**Tool terkait:** [`prod_draft_create`](produksi.md#prod_draft_create), [`inv_items_list`](#inv_items_list)

### inv_item_create

**Ringkasan:** Membuat master item persediaan baru (kode unik, nama, satuan, kategori, minimum stok, akun persediaan opsional). Stok awal 0; tidak ada jurnal. Stok awal tidak diisi lewat tool: orang mengimpornya dari Excel di halaman Persediaan, supaya harga dan Ekuitas Saldo Awal ikut tercatat. inv_mov_create menolak akun itu sebagai lawan, dan opname menilai surplus dengan rata-rata barang, yang di barang baru masih 0.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `inventory` / `edit`)
- **Handler:** `POST /api/inventory/items` (src/routes/inventory/items.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `code` | body | `string` | ya | Kode item unik (400 bila sudah dipakai). |
| `name` | body | `string` | ya | Nama. |
| `unit` | body | `string` | ya | Satuan dasar (mis. kg, pcs). |
| `category` | body | `string` | tidak | Kategori barang. |
| `description` | body | `string` | tidak | Keterangan. |
| `minimumStock` | body | `number` | tidak | Batas stok minimum untuk peringatan stok rendah (default 0). |
| `accountId` | body | `string` | tidak | Opsional: UUID akun persediaan khusus item; kosong = akun Persediaan Umum 1.4.0. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_item_create",
  "args": {
    "code": "<code>",
    "name": "<name>",
    "unit": "<unit>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Item yang dibuat (201) beserta akun terkait.>"
}
```

**Isi hasil:** Item yang dibuat (201) beserta akun terkait.

**Efek pembukuan/stok:** Tidak ada efek GL/stok (hanya master; stok 0, WAC 0).

**Teks konfirmasi:** Buat item persediaan {code} - {name} (satuan {unit})?

**Error umum**

- 400: Kode item sudah digunakan
- 400: ACCOUNT_GROUP / ACCOUNT_ROOT_TYPE / ACCOUNT_INACTIVE / ACCOUNT_CONTROL: akun persediaan bukan akun ASSET detail aktif non-kontrol

**Tool terkait:** [`inv_item_update`](#inv_item_update), [`inv_items_list`](#inv_items_list)

### inv_item_delete

**Ringkasan:** Menghapus PERMANEN master item yang belum pernah punya mutasi stok. Ditolak ITEM_HAS_MOVEMENTS bila item pernah punya mutasi stok, termasuk yang sudah dibatalkan (riwayat stok tidak dihapus), masih memiliki stok (termasuk negatif; ITEM_HAS_STOCK) atau sudah dipakai di invoice penjualan/pembelian; gunakan inv_item_update isActive=false untuk menonaktifkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `inventory` / `edit`)
- **Handler:** `DELETE /api/inventory/items/:id` (src/routes/inventory/items.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID item. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_item_delete",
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
  "confirm": "HAPUS PERMANEN item <id>? Tindakan ini tidak dapat dibatalkan."
}
```

**Isi hasil:** Pesan {message: 'Item stok berhasil dihapus.'}.

**Efek pembukuan/stok:** Tidak ada jurnal. Hard delete master item tanpa riwayat mutasi stok (tidak dapat dikembalikan); baris stock_movements tidak pernah ikut dihapus.

**Teks konfirmasi:** HAPUS PERMANEN item {id}? Tindakan ini tidak dapat dibatalkan.

**Error umum**

- 400 ITEM_HAS_MOVEMENTS: item pernah punya mutasi stok (termasuk yang dibatalkan); nonaktifkan item lewat inv_item_update isActive=false
- 400: ITEM_HAS_STOCK: item masih memiliki stok (termasuk negatif)
- 400: item sudah dipakai di invoice
- 404: item tidak ditemukan

**Tool terkait:** [`inv_item_update`](#inv_item_update)

### inv_item_stock_card

**Ringkasan:** Kartu stok bernilai satu item: gerakan stok aktif dalam rentang tanggal (WIB) dengan saldo kuantitas dan saldo nilai buku sesudah tiap gerakan, saldo awal (per akhir hari sebelum tanggal awal) dan saldo akhir (sama dengan snapshot per tanggal akhir). Dengan warehouseId: kuantitas gudang itu dan nilai tiap gerakan, tanpa saldo nilai (nilai dicatat per item, transfer tidak memindah nilai).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/items/:id/stock-card` (src/routes/inventory/items.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID item persediaan. |
| `from` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). Default tanggal 1 bulan tanggal akhir. |
| `to` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). Default hari ini (WIB). Rentang paling lama 366 hari. |
| `warehouseId` | query | `string` | tidak | Opsional: UUID gudang; kartu per gudang tanpa saldo nilai. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_item_stock_card",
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
  "data": "<{item, warehouseId, from, to, valueAvailableFrom, opening:{qty, value}, closing:{qty, valu>"
}
```

**Isi hasil:** {item, warehouseId, from, to, valueAvailableFrom, opening:{qty, value}, closing:{qty, value}, rows:[{id, date, movementNumber, movementType, warehouse, referenceType, referenceId, referenceNumber, notes, qty (bertanda), valueDelta (bertanda), unitCost, balanceQty, balanceValue}]}. Nilai null pada kartu per gudang dan untuk tanggal sebelum nilai awal buku nilai item (valueAvailableFrom).

**Prasyarat**

- Item harus ada.

**Error umum**

- 404: item tidak ditemukan
- 400: parameter tanggal tidak valid / tanggal awal sesudah tanggal akhir / rentang lebih dari 366 hari
- 400: gudang tidak ditemukan
- 400 STOCK_CARD_TOO_MANY_ROWS: lebih dari 2000 gerakan dalam rentang; persempit tanggalnya

**Tool terkait:** [`inv_mov_list`](#inv_mov_list), [`wh_stock_snapshot`](#wh_stock_snapshot), [`inv_items_list`](#inv_items_list)

### inv_item_update

**Ringkasan:** Mengubah master item (kode, nama, satuan, kategori, deskripsi, minimum stok, akun persediaan, status aktif). Tidak mengubah stok maupun WAC dan tidak menjurnal ulang. accountId harus akun ASSET detail aktif yang bukan akun kontrol selain Persediaan (ACCOUNT_GROUP, ACCOUNT_ROOT_TYPE, ACCOUNT_INACTIVE, ACCOUNT_CONTROL); accountId juga harus berada di kelompok akun Persediaan (ITEM_ACCOUNT_NOT_INVENTORY). Mengganti accountId ditolak selama item punya stok di item atau gudang mana pun, termasuk stok negatif, atau masih ada di Surat Jalan yang belum ditagih (ITEM_ACCOUNT_HAS_STOCK). Mengganti satuan ditolak bila item sudah punya mutasi stok aktif atau stok (ITEM_UNIT_IN_USE). Menonaktifkan item ditolak selama item punya stok atau ada di Surat Jalan yang belum ditagih (ITEM_HAS_STOCK).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `inventory` / `edit`)
- **Handler:** `PUT /api/inventory/items/:id` (src/routes/inventory/items.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID item. |
| `code` | body | `string` | tidak | Kode. |
| `name` | body | `string` | tidak | Nama. |
| `unit` | body | `string` | tidak | Satuan. |
| `category` | body | `string` | tidak | Kategori barang. |
| `description` | body | `string` | tidak | Keterangan. |
| `minimumStock` | body | `number` | tidak |  |
| `accountId` | body | `string` | tidak | ID akun COA. |
| `isActive` | body | `boolean` | tidak | false = nonaktifkan item (tidak bisa dipakai transaksi baru); ditolak bila item masih punya stok (ITEM_HAS_STOCK). |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["category"]`): `category`, `description`, `accountId`

**Contoh pemanggilan**

```json
{
  "tool": "inv_item_update",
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
  "confirm": "Ubah master item <id>?"
}
```

**Isi hasil:** Item setelah diperbarui.

**Efek pembukuan/stok:** Tidak ada efek GL/stok langsung. Catatan: mengganti accountId membuat transaksi baru memakai akun lain (jurnal lama tidak dipindah).

**Teks konfirmasi:** Ubah master item {id}?

**Error umum**

- 404: item tidak ditemukan
- 400: ACCOUNT_GROUP / ACCOUNT_ROOT_TYPE / ACCOUNT_INACTIVE / ACCOUNT_CONTROL: akun persediaan tidak valid
- 400: ITEM_ACCOUNT_NOT_INVENTORY: akun bukan bagian dari kelompok akun Persediaan
- 400: ITEM_ACCOUNT_HAS_STOCK: akun tidak dapat diganti selama item masih punya stok atau Surat Jalan belum ditagih
- 400: ITEM_UNIT_IN_USE: satuan tidak dapat diganti setelah item punya mutasi stok atau stok
- 400: ITEM_HAS_STOCK: item tidak dapat dinonaktifkan selama masih punya stok atau Surat Jalan belum ditagih

**Tool terkait:** [`inv_items_list`](#inv_items_list)

### inv_items_list

**Ringkasan:** Daftar master item persediaan dengan stok saat ini, biaya rata-rata (WAC), akun persediaan, dan minimum stok. Bila warehouseId diberikan, currentStock diganti saldo gudang itu. Mode halaman daftar (aktif bila sort/stockStatus/category dikirim) menambah status stok per baris.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Catatan akses:** GET data referensi terbuka untuk semua user login (requireWrite); hanya tulis butuh izin edit modul inventory. Lewat AIRA butuh izin lihat modul inventory: jawabannya memuat stok dan HPP.
- **Handler:** `GET /api/inventory/items` (src/routes/inventory/items.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `page` | query | `string` | tidak | Nomor halaman (mulai 1). |
| `limit` | query | `string` | tidak | Jumlah baris per halaman (maks 200). |
| `search` | query | `string` | tidak | Cari pada kode atau nama item (tanpa membedakan huruf besar/kecil). |
| `isActive` | query | `string` | tidak | 'true' / 'false' untuk menyaring item aktif/nonaktif. |
| `warehouseId` | query | `string` | tidak | UUID gudang; stok yang ditampilkan menjadi saldo gudang tersebut. |
| `category` | query | `string` | tidak | Saring persis pada kategori item. |
| `stockStatus` | query | enum: `out`, `low`, `ok` | tidak | Status stok: out = habis, low = di bawah minimum, ok = cukup. |
| `sort` | query | `string` | tidak | Urutan: code\|name\|category\|currentStock\|minimumStock\|stockValue; awali '-' untuk menurun. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_items_list",
  "args": {
    "page": "<page>",
    "limit": "<limit>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {data:[item], total, page, limit}; item memuat code, name, unit, category, currentSt>"
}
```

**Isi hasil:** Objek {data:[item], total, page, limit}; item memuat code, name, unit, category, currentStock, minimumStock, averageCost, account (+ stockStatus pada mode halaman daftar).

**Tool terkait:** [`inv_items_summary`](#inv_items_summary), [`inv_item_batches`](#inv_item_batches), [`inv_item_create`](#inv_item_create)

### inv_items_summary

**Ringkasan:** Total KPI untuk filter yang sama dengan daftar item (search, isActive, warehouseId, category, stockStatus): jumlah item, total nilai, jumlah habis/rendah, serta daftar kategori.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Catatan akses:** GET terbuka untuk semua user login. Lewat AIRA butuh izin lihat modul inventory: jawabannya memuat stok dan HPP.
- **Handler:** `GET /api/inventory/items/summary` (src/routes/inventory/items.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `search` | query | `string` | tidak | Kata kunci pencarian (nomor dokumen / nama). |
| `isActive` | query | `string` | tidak | Status aktif. |
| `warehouseId` | query | `uuid` | tidak | ID gudang. |
| `category` | query | `string` | tidak | Kategori barang. |
| `stockStatus` | query | enum: `out`, `low`, `ok` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "inv_items_summary",
  "args": {
    "search": "<search>",
    "isActive": "<isActive>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek ringkasan KPI item (jumlah, nilai, habis/rendah, kategori).>"
}
```

**Isi hasil:** Objek ringkasan KPI item (jumlah, nilai, habis/rendah, kategori).

**Tool terkait:** [`inv_items_list`](#inv_items_list)

### inv_mov_cancel

**Ringkasan:** Membatalkan pergerakan stok manual: stok gudang dan total dibalik, jurnal terkait dibatalkan (ledger ikut batal, saldo akun dikurangi per baris jurnal). Mutasi milik dokumen (STT, surat jalan, retur, produksi, opname, transfer, invoice lama) dibatalkan dari dokumennya; saldo awal dikoreksi lewat Penyesuaian Stok.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `inventory` / `edit`, capability `doc.cancel`)
- **Handler:** `PUT /api/inventory/movements/:id/cancel` (src/routes/inventory/movements.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID pergerakan stok. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_mov_cancel",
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
  "confirm": "Batalkan pergerakan stok <id>? Stok dan jurnal akan dibalik."
}
```

**Isi hasil:** Pesan sukses pembatalan.

**Efek pembukuan/stok:** Stok dan nilainya dibalik persis (In dikurangi / Out ditambah); jurnal terkait status Cancelled + saldo akun dikurangi per baris jurnal; COGS backfill dibalik. Bila barang item itu sudah keluar sesudah pergerakan lama, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay gerakan stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN bertanggal hari ini, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama.

**Teks konfirmasi:** Batalkan pergerakan stok {id}? Stok dan jurnal akan dibalik.

**Prasyarat**

- User memiliki capability doc.cancel.
- Bukan mutasi milik dokumen, bukan saldo awal, dan bukan TransferIn/TransferOut.
- Untuk pergerakan masuk: stok saat ini cukup untuk pembalikan.
- Tahun buku tanggal pergerakan dan jurnalnya masih terbuka.

**Error umum**

- 400: gerakan sudah dibatalkan
- 400 MOVEMENT_DOCUMENT_LOCKED: mutasi milik dokumen (STT, surat jalan, retur, produksi, opname, transfer, invoice lama) atau saldo awal tidak dapat diedit per baris; ubah dari dokumennya, saldo awal lewat Penyesuaian Stok
- 400: stok masuk ini sudah dipakai sebagai batch sumber transaksi lain (mis. transfer atau stok keluar); batalkan transaksi tersebut dulu
- 400 STOCK_INSUFFICIENT: stok di gudang mutasi tidak cukup untuk pembalikan (dicek per gudang, bukan total item)
- 409 TRUE_UP_PRE_BASELINE: gerakan stok dokumen ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat gerakan stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa gerakan dokumen ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembatalan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembatalan butuh koreksi nilai
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 403: tanpa capability doc.cancel
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`inv_mov_get`](#inv_mov_get), [`inv_mov_create`](#inv_mov_create)

### inv_mov_create

**Ringkasan:** Mencatat pergerakan stok manual (In, Out, AdjustmentIn, AdjustmentOut) pada satu item di satu gudang aktif. Langsung mengubah stok gudang dan stok total, menghitung ulang WAC pada stok masuk, dan memposting jurnal otomatis. Stok masuk wajib harga satuan > 0 dan akun lawan; stok keluar selalu dinilai rata-rata (WAC) item (unitCost dari input diabaikan) dengan akun lawan default Selisih Persediaan. Gudang default dipakai bila warehouseId kosong. Referensi dokumen (referenceType/referenceId) diisi sistem: nilai dari input diabaikan dan disimpan kosong, hanya referenceNumber (teks bebas) yang disimpan. Mutasi milik dokumen dibatalkan dari dokumennya.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `inventory` / `edit`)
- **Handler:** `POST /api/inventory/movements` (src/routes/inventory/movements.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `itemId` | body | `string` | ya | UUID item persediaan (harus aktif). |
| `warehouseId` | body | `uuid` | tidak | UUID gudang aktif; kosong = gudang default aktif. |
| `movementType` | body | enum: `In`, `Out`, `AdjustmentIn`, `AdjustmentOut` | ya | In = stok masuk, Out = stok keluar, AdjustmentIn/AdjustmentOut = penyesuaian tambah/kurang. |
| `quantity` | body | `number` | ya | Kuantitas (> 0). |
| `unitCost` | body | `number` | tidak | Harga satuan stok masuk (In/AdjustmentIn), wajib > 0. Diabaikan untuk stok keluar (Out/AdjustmentOut): sistem selalu menilai stok keluar dengan rata-rata (WAC) item saat disimpan. |
| `date` | body | `date` | ya | Tanggal transaksi (YYYY-MM-DD) - harus berada di tahun fiskal aktif. |
| `offsetAccountId` | body | `string` | tidak | UUID akun lawan jurnal (dari coa_flat rule=stock_offset). Wajib untuk In/AdjustmentIn. Untuk Out/AdjustmentOut opsional: kosong = akun Selisih Persediaan (role INVENTORY_VARIANCE). Ditolak: Ekuitas Saldo Awal, akun kontrol, akun pajak, akun grup/nonaktif, akun di kelompok persediaan. |
| `referenceType` | body | `string` | tidak | Diabaikan: referensi dokumen hanya diisi sistem oleh dokumen pemiliknya. |
| `referenceId` | body | `string` | tidak | Diabaikan: referensi dokumen hanya diisi sistem oleh dokumen pemiliknya. |
| `referenceNumber` | body | `string` | tidak | Nomor referensi teks bebas (mis. nomor nota). |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `sourceMovementId` | body | `uuid` | tidak | Opsional UUID batch sumber untuk Out/AdjustmentOut: harus pergerakan masuk (In/AdjustmentIn/TransferIn) aktif untuk item yang sama; gudang boleh berbeda. Diabaikan untuk stok masuk. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_mov_create",
  "args": {
    "itemId": "<id>",
    "movementType": "In",
    "quantity": 1,
    "date": "2026-01-31"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Catat In 1 untuk item <id> tanggal 2026-01-31 (biaya satuan {unitCost}; stok keluar dinilai rata-rata sistem)? Stok dan jurnal akan langsung berubah."
}
```

**Isi hasil:** Pergerakan stok yang dibuat (201) dengan nomor SM dan journalEntryId bila ada jurnal.

**Efek pembukuan/stok:** Stok: +/- qty di gudang & total item; nilai persediaan item ikut bergerak dan rata-rata dihitung dari nilai itu. Nilai: masuk = qty x unitCost; keluar = bagian nilai persediaan item (nilai x qty / stok; sisa penuh bila stok habis), unitCost dari klien diabaikan. GL (bila nilai > 0, jurnal JV-... sumber Dokumen sistem): masuk = DR Persediaan item (akun item atau 1.4.0) / CR akun lawan; keluar = DR akun lawan (default Selisih Persediaan) / CR Persediaan.

**Teks konfirmasi:** Catat {movementType} {quantity} untuk item {itemId} tanggal {date} (biaya satuan {unitCost}; stok keluar dinilai rata-rata sistem)? Stok dan jurnal akan langsung berubah.

**Prasyarat**

- Tahun fiskal terbuka untuk tanggal transaksi.
- Stok gudang cukup untuk Out/AdjustmentOut.
- In/AdjustmentIn: unitCost > 0 dan offsetAccountId diisi.
- Out/AdjustmentOut tanpa offsetAccountId: akun Selisih Persediaan dipetakan ke akun rinci tersendiri (bukan akun Pembulatan).

**Error umum**

- 400: tidak ada tahun fiskal aktif untuk tanggal ini
- 400 STOCK_INSUFFICIENT: stok gudang tidak cukup untuk Stok Keluar / Penyesuaian Stok - (pesan menyebut tersedia dan dibutuhkan)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400: item tidak aktif / tidak ditemukan, gudang tidak aktif
- 400 MOVEMENT_SOURCE_BATCH_INVALID: batch sumber tidak ditemukan, milik item lain, sudah dibatalkan, atau bukan stok masuk; pilih batch masuk aktif item yang sama
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 MANUAL_IN_ZERO_COST: stok masuk / Penyesuaian Stok + tanpa unitCost > 0; isi harga satuan
- 400 OFFSET_REQUIRED: stok masuk / Penyesuaian Stok + tanpa offsetAccountId; pilih akun lawan
- 400 ACCOUNT_CONTROL / ACCOUNT_GROUP / ACCOUNT_INACTIVE: akun lawan adalah Ekuitas Saldo Awal, akun kontrol (piutang, hutang, uang muka, persediaan, hutang belum ditagih), akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan, akun pajak, akun grup, atau akun nonaktif
- 400 STOCK_OFFSET_INVENTORY: akun lawan berada di kelompok akun persediaan
- 400 INVENTORY_VARIANCE_UNSAFE: stok keluar tanpa akun lawan sementara akun Selisih Persediaan dipetakan ke akun grup atau sama dengan akun Pembulatan; isi offsetAccountId atau minta akuntan memetakan akun Selisih Persediaan tersendiri
- 400 ACCOUNT_MAPPING_MISSING: stok keluar tanpa akun lawan sementara akun Selisih Persediaan belum dipetakan

**Tool terkait:** [`inv_mov_cancel`](#inv_mov_cancel), [`inv_mov_list`](#inv_mov_list), [`opn_create`](#opn_create)

### inv_mov_get

**Ringkasan:** Detail satu pergerakan stok (nomor SM, item, gudang, jenis, kuantitas, biaya satuan, akun lawan, referensi dokumen, status batal).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/movements/:id` (src/routes/inventory/movements.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID pergerakan stok. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_mov_get",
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
  "data": "<Objek pergerakan stok beserta item dan akun lawan.>"
}
```

**Isi hasil:** Objek pergerakan stok beserta item dan akun lawan.

**Error umum**

- 404: gerakan stok tidak ditemukan

**Tool terkait:** [`inv_mov_list`](#inv_mov_list), [`inv_mov_update`](#inv_mov_update), [`inv_mov_cancel`](#inv_mov_cancel)

### inv_mov_list

**Ringkasan:** Daftar pergerakan stok (kartu stok) dengan filter item, gudang, jenis, status aktif/batal, rentang tanggal, dan pencarian. Tanpa sort, urutan nomor SM menurun.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/movements` (src/routes/inventory/movements.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `itemId` | query | `uuid` | tidak | UUID item. |
| `warehouseId` | query | `uuid` | tidak | UUID gudang. |
| `movementType` | query | `string` | tidak | Jenis: In, Out, AdjustmentIn, AdjustmentOut, TransferIn, TransferOut, Revaluation (sesuai enum StockMovementType). Revaluation = koreksi nilai saja (qty 0, tanpa gudang), dibuat sistem. |
| `status` | query | enum: `active`, `cancelled` | tidak | active = hanya yang berlaku, cancelled = hanya yang dibatalkan. |
| `startDate` | query | `date` | tidak | Awal rentang (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Akhir rentang (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor SM / referensi / item / catatan. |
| `sort` | query | `string` | tidak | date\|movementNumber\|item\|quantity\|totalValue; awali '-' untuk menurun. |
| `page` | query | `number` | tidak | Halaman (mulai 1). |
| `limit` | query | `number` | tidak | Baris per halaman (default 50, maks 200). |

**Contoh pemanggilan**

```json
{
  "tool": "inv_mov_list",
  "args": {
    "itemId": "00000000-0000-0000-0000-000000000000",
    "warehouseId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek {data:[pergerakan dengan item, gudang, akun lawan], total, page, limit}.>"
}
```

**Isi hasil:** Objek {data:[pergerakan dengan item, gudang, akun lawan], total, page, limit}.

**Error umum**

- 400: filter status/tipe/tanggal tidak valid

**Tool terkait:** [`inv_mov_summary`](#inv_mov_summary), [`inv_mov_get`](#inv_mov_get)

### inv_mov_summary

**Ringkasan:** Total KPI pergerakan stok (jumlah, kuantitas dan nilai masuk/keluar, yang dibatalkan) untuk filter yang sama dengan inv_mov_list. Transfer antargudang TIDAK masuk total masuk/keluar; dilaporkan terpisah (transferIn*/transferOut*).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi, Viewer (modul `inventory` / `view`)
- **Handler:** `GET /api/inventory/movements/summary` (src/routes/inventory/movements.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `itemId` | query | `uuid` | tidak |  |
| `warehouseId` | query | `uuid` | tidak | ID gudang. |
| `movementType` | query | `string` | tidak | Jenis mutasi stok (enum StockMovementType, termasuk Revaluation). |
| `status` | query | enum: `active`, `cancelled` | tidak | Filter status dokumen. |
| `startDate` | query | `date` | tidak | Tanggal awal (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Tanggal akhir (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Kata kunci pencarian (nomor dokumen / nama). |

**Contoh pemanggilan**

```json
{
  "tool": "inv_mov_summary",
  "args": {
    "itemId": "00000000-0000-0000-0000-000000000000",
    "warehouseId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Objek total pergerakan masuk/keluar/dibatalkan (jumlah, qty, nilai): inCount/inQty/inValue>"
}
```

**Isi hasil:** Objek total pergerakan masuk/keluar/dibatalkan (jumlah, qty, nilai): inCount/inQty/inValue = In + AdjustmentIn, outCount/outQty/outValue = Out + AdjustmentOut (tanpa transfer); transferInCount/transferInQty/transferInValue dan transferOutCount/transferOutQty/transferOutValue = transfer antargudang aktif, di luar total; plus revaluationCount/revaluationValue: baris Revaluation (nilai saja, qty 0) tidak masuk total masuk/keluar; revaluationValue = jumlah bertanda (positif menaikkan, negatif menurunkan nilai persediaan).

**Tool terkait:** [`inv_mov_list`](#inv_mov_list)

### inv_mov_update

**Ringkasan:** Mengedit pergerakan stok manual dengan cara membatalkan yang lama (stok dan jurnal dibalik) lalu membuat yang baru; baris lama dibalik sebesar nilainya di buku nilai persediaan, dengan koreksi nilai otomatis bila barangnya sudah keluar sesudahnya dan penyelesaian COGS backfill disesuaikan. BUKAN edit draft. Aturan nilai dan akun lawan sama dengan inv_mov_create: stok keluar dinilai rata-rata item sesudah pembalikan baris lama (unitCost diabaikan), stok masuk wajib unitCost > 0 dan akun lawan. Referensi dokumen diisi sistem: referenceType di input diabaikan dan kolomnya tidak diubah. Mutasi milik dokumen (STT, surat jalan, retur, produksi, opname, transfer, invoice lama) dan saldo awal tidak dapat diedit per baris; ubah dari dokumennya, saldo awal lewat Penyesuaian Stok. Bila jenis baru stok masuk, tautan batch sumber dihapus.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `inventory` / `edit`, capability `doc.cancel`)
- **Handler:** `PUT /api/inventory/movements/:id` (src/routes/inventory/movements.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID pergerakan stok yang diedit. |
| `movementType` | body | enum: `In`, `Out`, `AdjustmentIn`, `AdjustmentOut` | ya | Jenis mutasi stok. |
| `quantity` | body | `number` | ya | Jumlah (qty). |
| `unitCost` | body | `number` | tidak | Harga satuan stok masuk (In/AdjustmentIn), wajib > 0. Diabaikan untuk stok keluar (Out/AdjustmentOut): sistem selalu menilai stok keluar dengan rata-rata (WAC) item saat disimpan. |
| `date` | body | `date` | ya | Tanggal dokumen (YYYY-MM-DD). |
| `offsetAccountId` | body | `string` | tidak | UUID akun lawan jurnal (dari coa_flat rule=stock_offset). Wajib untuk In/AdjustmentIn. Untuk Out/AdjustmentOut opsional: kosong = akun Selisih Persediaan (role INVENTORY_VARIANCE). Ditolak: Ekuitas Saldo Awal, akun kontrol, akun pajak, akun grup/nonaktif, akun di kelompok persediaan. |
| `referenceType` | body | `string` | tidak | Diabaikan: kolom referenceType tidak diubah lewat edit. |
| `referenceNumber` | body | `string` | tidak | Nomor referensi teks bebas. |
| `notes` | body | `string` | tidak | Catatan bebas. |

**Contoh pemanggilan**

```json
{
  "tool": "inv_mov_update",
  "args": {
    "id": "<id>",
    "movementType": "In",
    "quantity": 1,
    "date": "2026-01-31"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Ubah pergerakan stok <id> menjadi In 1 tanggal 2026-01-31 (biaya satuan {unitCost}; stok keluar dinilai rata-rata sistem)? Stok dan jurnal lama dibalik lalu dibuat ulang."
}
```

**Isi hasil:** Pergerakan stok hasil edit (pergerakan baru).

**Efek pembukuan/stok:** Pergerakan lama dibatalkan: stok dan nilainya kembali persis, jurnal lama berstatus Cancelled (saldo akun dikurangi per baris). Pergerakan baru (nomor SM baru) dan jurnal baru diposting sesuai isian (DR/CR Persediaan vs akun lawan seperti inv_mov_create; stok keluar dinilai dari nilai persediaan sesudah pembalikan); reverse+settle ulang COGS backfill. Bila barang item itu sudah keluar sesudah pergerakan lama, selisih nilai yang ikut keluar dikoreksi otomatis (true-up, hasil replay gerakan stok item sejak nilai awal buku nilai): satu jurnal JV-YYYYMM-NNNN bertanggal hari ini, DR/CR Persediaan item lawan akun terpetakan COGS, plus baris Revaluation; sisa nilai saat stok jadi 0 ikut disapu ke COGS di jurnal yang sama.

**Teks konfirmasi:** Ubah pergerakan stok {id} menjadi {movementType} {quantity} tanggal {date} (biaya satuan {unitCost}; stok keluar dinilai rata-rata sistem)? Stok dan jurnal lama dibalik lalu dibuat ulang.

**Prasyarat**

- Pergerakan belum dibatalkan.
- Bukan mutasi milik dokumen (STT, surat jalan, retur, produksi, opname, transfer, invoice lama), bukan saldo awal, dan bukan TransferIn/TransferOut.
- User memiliki capability doc.cancel.
- Tahun buku tanggal lama dan tanggal baru masih terbuka.

**Error umum**

- 400: gerakan sudah dibatalkan
- 400: pergerakan lama tanpa gudang tidak dapat diedit; batalkan lalu catat ulang
- 400 MOVEMENT_DOCUMENT_LOCKED: mutasi milik dokumen (STT, surat jalan, retur, produksi, opname, transfer, invoice lama) atau saldo awal tidak dapat diedit per baris; ubah dari dokumennya, saldo awal lewat Penyesuaian Stok
- 400: stok masuk ini sudah dipakai sebagai batch sumber transaksi lain (mis. transfer atau stok keluar); batalkan transaksi tersebut dulu
- 400 STOCK_INSUFFICIENT: stok di gudang mutasi tidak cukup untuk membalik Stok Masuk lama, atau untuk Stok Keluar / Penyesuaian Stok - yang baru (dicek per gudang, bukan total item)
- 409 TRUE_UP_PRE_BASELINE: gerakan stok dokumen ini dicatat sebelum buku nilai dirilis (termasuk nilai awalnya, walau bertanggal sesudahnya) dan barangnya sudah ikut keluar; koreksi nilainya lewat jurnal manual akuntan
- 409 TRUE_UP_UNEXPLAINED: riwayat gerakan stok item tidak menjelaskan stok dan nilainya saat ini, atau tanpa gerakan dokumen ini barang yang keluar sesudahnya melebihi stok (stok minus); koreksi nilai tidak bisa dihitung otomatis, hubungi akuntan
- 400 PERIOD_LOCKED / PERIOD_CLOSED: hari pembatalan (tanggal jurnal koreksi nilai) di periode terkunci atau tahun buku tertutup, bila pembatalan butuh koreksi nilai
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 FISCAL_YEAR_MISSING: tanggal baru tidak punya tahun buku
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400 MANUAL_IN_ZERO_COST: stok masuk / Penyesuaian Stok + tanpa unitCost > 0; isi harga satuan
- 400 OFFSET_REQUIRED: stok masuk / Penyesuaian Stok + tanpa offsetAccountId; pilih akun lawan
- 400 ACCOUNT_CONTROL / ACCOUNT_GROUP / ACCOUNT_INACTIVE: akun lawan adalah Ekuitas Saldo Awal, akun kontrol (piutang, hutang, uang muka, persediaan, hutang belum ditagih), akun aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, dan hutang reimburse karyawan, akun pajak, akun grup, atau akun nonaktif
- 400 STOCK_OFFSET_INVENTORY: akun lawan berada di kelompok akun persediaan
- 400 INVENTORY_VARIANCE_UNSAFE: stok keluar tanpa akun lawan sementara akun Selisih Persediaan dipetakan ke akun grup atau sama dengan akun Pembulatan; isi offsetAccountId atau minta akuntan memetakan akun Selisih Persediaan tersendiri
- 400 ACCOUNT_MAPPING_MISSING: stok keluar tanpa akun lawan sementara akun Selisih Persediaan belum dipetakan
- 403: tanpa capability doc.cancel

**Tool terkait:** [`inv_mov_get`](#inv_mov_get), [`inv_mov_cancel`](#inv_mov_cancel)

### opn_cancel

**Ringkasan:** Membatalkan Stok Opname yang sudah final: penyesuaian stok dibalik (pergerakan penyesuaian dibatalkan), jurnal JV-<nomor opname> dan satelitnya dibatalkan dengan pembatal tercatat, saldo akun dibalik per baris jurnal. Opname Draft atau yang sudah batal tidak dapat dibatalkan.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `stock_opname` / `edit`, capability `doc.cancel`)
- **Handler:** `PUT /api/stock-opname/:id/cancel` (src/routes/stockOpname.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID stok opname. |

**Contoh pemanggilan**

```json
{
  "tool": "opn_cancel",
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
  "confirm": "Batalkan stok opname <id>? Penyesuaian stok dan jurnal selisih akan dibalik."
}
```

**Isi hasil:** Pesan sukses pembatalan.

**Efek pembukuan/stok:** Stok dibalik sebesar -selisih; baris yang gerakannya sudah batal (data lama) dilewati, tidak dibalik dua kali; pergerakan penyesuaian isCancelled; jurnal selisih persediaan Cancelled dan saldo akun dibalik per baris jurnal. Semua baris opname dibalik persis sebesar nilainya di buku nilai persediaan; bila barang item sudah keluar sejak opname, selisih nilai yang terbawa keluar dikoreksi (baris Revaluation + jurnal DR/CR Persediaan lawan HPP, bertanggal hari pembatalan), dan sisa nilai saat stok jadi 0 disapu ke HPP. Ditolak 409 OPNAME_LEGACY_REVALUATION untuk opname lama yang revaluasinya dijurnal tanpa baris Revaluation.

**Teks konfirmasi:** Batalkan stok opname {id}? Penyesuaian stok dan jurnal selisih akan dibalik.

**Prasyarat**

- User memiliki capability doc.cancel.
- Stok item saat ini cukup untuk membalik surplus.
- Tahun buku dokumen dan jurnalnya masih terbuka; bila ada koreksi nilai, periode hari pembatalan juga terbuka.

**Error umum**

- 400: stok opname sudah dibatalkan
- 400 STOCK_INSUFFICIENT: stok gudang opname tidak cukup untuk membalik surplus (dijumlah per item per gudang)
- 400 STALE_STATUS: permintaan lain (klik ganda/retry) sudah membatalkan opname ini lebih dulu; tidak ada yang dibalik dua kali
- 409 OPNAME_LEGACY_REVALUATION: opname lama berisi revaluasi nilai dari sebelum buku nilai persediaan; minta akuntan membuat jurnal koreksi
- 409 TRUE_UP_PRE_BASELINE: baris opname dicatat sebelum buku nilai dirilis dan barangnya sudah keluar; minta akuntan membuat jurnal koreksi
- 409 TRUE_UP_UNEXPLAINED: riwayat gerakan stok item tidak menjelaskan stok dan nilainya, koreksi nilai tidak bisa dihitung otomatis
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 403: tanpa capability doc.cancel
- 400 PERIOD_CLOSED: tahun buku dokumen atau jurnalnya tertutup (pesan menyebut stok opname), koreksi lewat jurnal manual di periode berjalan
- 400 JOURNAL_ALREADY_REVERSED: jurnal opname sudah dibalik dengan jurnal lain; periksa/batalkan jurnal pembaliknya dulu, tidak ada yang berubah
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`opn_get`](#opn_get)

### opn_create

**Ringkasan:** Membuat dan langsung memfinalkan Stok Opname satu gudang dalam satu langkah (untuk hitungan yang belum selesai pakai opn_draft_create): hanya baris yang diubah yang dikirim, masing-masing dengan stok sistem per tanggal opname yang ditampilkan (ambil dulu lewat opn_system_stock). Selisih stok aktual vs stok sistem per tanggal opname menjadi pergerakan penyesuaian stok bertanggal opname + jurnal selisih persediaan. Revaluasi nilai satuan lewat opname tidak ada lagi.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `stock_opname` / `edit`)
- **Handler:** `POST /api/stock-opname` (src/routes/stockOpname.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal opname (YYYY-MM-DD), harus di tahun fiskal aktif. Stok sistem dihitung per akhir tanggal ini (WIB). |
| `warehouseId` | body | `uuid` | ya | UUID gudang yang dihitung (wajib; satu sesi opname per gudang). |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `items` | body | `array<object>` | ya | Hanya baris yang diubah: [{itemId, actualStock, expectedSystemStock, notes?}]; satu item sekali per opname. unitCost ditolak (400). |
| `items[].itemId` | body | `uuid` | ya |  |
| `items[].actualStock` | body | `number` | ya | Stok fisik hasil hitung (>= 0). |
| `items[].expectedSystemStock` | body | `number` | ya | Stok sistem per tanggal opname yang ditampilkan saat baris diisi (dari opn_system_stock); beda > 0,0005 dari stok sistem saat posting = 409 OPNAME_STOCK_CHANGED. |
| `items[].notes` | body | `string` | tidak |  |

**Contoh pemanggilan**

```json
{
  "tool": "opn_create",
  "args": {
    "date": "2026-01-31",
    "warehouseId": "00000000-0000-0000-0000-000000000000",
    "items": [
      {
        "itemId": "00000000-0000-0000-0000-000000000000",
        "actualStock": 1,
        "expectedSystemStock": 1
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
  "confirm": "Finalkan stok opname tanggal 2026-01-31 gudang 00000000-0000-0000-0000-000000000000? Stok dan jurnal selisih akan langsung diposting."
}
```

**Isi hasil:** 201 objek opname (status Submitted) dengan nomor SO-... dan baris item.

**Efek pembukuan/stok:** Per baris berselisih (stok aktual - stok sistem per tanggal opname): SM AdjustmentIn/Out di gudang opname, bertanggal opname. Lewat buku nilai persediaan: surplus bernilai qty x rata-rata (ikut rata-rata), defisit dinilai dari buku nilai. GL lewat jalur posting bersama (sumber Dokumen sistem, nomor JV-<nomor opname>): surplus = DR Persediaan (akun item atau 1.4.0) / CR Selisih Persediaan (INVENTORY_VARIANCE); defisit = DR Selisih Persediaan / CR Persediaan. Baris tanpa selisih hanya disimpan, tanpa pergerakan dan jurnal.

**Teks konfirmasi:** Finalkan stok opname tanggal {date} gudang {warehouseId}? Stok dan jurnal selisih akan langsung diposting.

**Prasyarat**

- Tahun fiskal aktif untuk tanggal opname.
- Tidak ada sesi opname berstatus Draft lain.
- Stok sistem per tanggal tiap baris diambil lewat opn_system_stock tepat sebelum posting.
- Akun Selisih Persediaan (INVENTORY_VARIANCE) dipetakan ke akun rinci tersendiri, bukan akun grup atau akun Pembulatan.

**Error umum**

- 400: tidak ada tahun fiskal aktif
- 400: masih ada stok opname Draft
- 400: gudang opname wajib dipilih / tidak ditemukan / tidak aktif
- 400: nilai satuan tidak dapat diubah lewat stok opname (unitCost dikirim)
- 400: stok sistem yang ditampilkan form wajib dikirim (expectedSystemStock kosong)
- 400: stok aktual tidak boleh negatif
- 400: satu item hanya boleh muncul sekali dalam satu stok opname
- 400: item tidak ditemukan
- 409 OPNAME_STOCK_CHANGED: stok sistem per tanggal opname berubah sejak baris diisi; respons memuat items [{itemId, itemName, expectedSystemStock, systemStock}], ambil ulang lewat opn_system_stock lalu periksa barisnya
- 409 OPNAME_LATER_COUNT_EXISTS: item sudah dihitung di stok opname aktif gudang yang sama bertanggal sesudahnya; batalkan stok opname itu dulu (nomornya ada di pesan), lalu hitung ulang
- 400 STOCK_INSUFFICIENT: opname bertanggal mundur yang defisitnya melebihi stok gudang saat ini
- 400 INVENTORY_VARIANCE_UNSAFE: akun Selisih Persediaan dipetakan ke akun grup atau sama dengan akun Pembulatan
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`opn_system_stock`](#opn_system_stock), [`opn_get`](#opn_get), [`opn_cancel`](#opn_cancel), [`inv_items_list`](#inv_items_list), [`opn_draft_create`](#opn_draft_create)

### opn_draft_create

**Ringkasan:** Menyimpan hitungan Stok Opname satu gudang sebagai DRAF (nomor DSO-...) supaya bisa dilanjutkan bertahap. Tidak ada efek stok, jurnal, atau nomor SO. Satu gudang paling banyak punya satu draf terbuka.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_opname` atau `stock_opname_draft` / `edit`)
- **Handler:** `POST /api/stock-opname/drafts` (src/routes/stockOpnameDrafts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal opname (YYYY-MM-DD). |
| `warehouseId` | body | `uuid` | ya | UUID gudang yang dihitung. Tidak bisa diganti sesudah draf dibuat. |
| `notes` | body | `string` | tidak | Catatan bebas (maks 1000 karakter). |
| `items` | body | `array<object>` | ya | Baris yang sudah dihitung, minimal satu dan maksimal 1000 per permintaan; satu item sekali. Sisanya ditambahkan lewat opn_draft_update. |
| `items[].itemId` | body | `uuid` | ya | UUID item. |
| `items[].actualStock` | body | `number` | ya | Stok fisik hasil hitung (>= 0). Kosong ditolak, tidak dibaca 0. |
| `items[].expectedSystemStock` | body | `number` | ya | Stok sistem per tanggal opname saat baris dihitung (dari opn_system_stock). |
| `items[].notes` | body | `string` | tidak | Catatan baris (maks 200 karakter). |

**Contoh pemanggilan**

```json
{
  "tool": "opn_draft_create",
  "args": {
    "date": "2026-01-31",
    "warehouseId": "00000000-0000-0000-0000-000000000000",
    "items": [
      {
        "itemId": "00000000-0000-0000-0000-000000000000",
        "actualStock": 1,
        "expectedSystemStock": 1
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
  "data": "<201 {id, draftNumber, date, warehouse, status, versi, notes, createdBy, updatedBy, jumlahB>"
}
```

**Isi hasil:** 201 {id, draftNumber, date, warehouse, status, versi, notes, createdBy, updatedBy, jumlahBaris, jumlahBerubah, items:[{itemId, code, name, unit, actualStock, expectedSystemStock, systemStock, berubah, notes, diubahOleh}]}. Baris `berubah` tampil paling atas.

**Efek pembukuan/stok:** Tidak ada efek GL/stok/WAC (hanya baris stock_opname_drafts status Draft).

**Teks konfirmasi:** Simpan draf stok opname tanggal {date} gudang {warehouseId}? Stok dan jurnal belum berubah.

**Error umum**

- 409 OPNAME_DRAFT_EXISTS: gudang itu masih punya draf terbuka (nomornya ada di pesan); lanjutkan lewat opn_draft_update
- 400: gudang opname tidak ditemukan / tidak aktif
- 400: item tidak ditemukan / muncul dua kali
- 400: stok aktual kosong atau negatif

**Tool terkait:** [`opn_system_stock`](#opn_system_stock), [`opn_draft_update`](#opn_draft_update), [`opn_draft_get`](#opn_draft_get)

### opn_draft_discard

**Ringkasan:** Membuang draf Stok Opname yang tidak jadi dipakai (status Discarded). Hitungannya tetap tersimpan dan bisa dibuka lagi lewat opn_draft_update dengan bukaLagi=true. Tidak berefek ke stok/GL.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_opname` atau `stock_opname_draft` / `edit`)
- **Handler:** `DELETE /api/stock-opname/drafts/:id` (src/routes/stockOpnameDrafts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | UUID draf opname. |
| `versi` | query | `number` | ya | Versi draf yang Anda baca terakhir. Bila draf sudah diubah sesudah itu, permintaan ditolak. |

**Contoh pemanggilan**

```json
{
  "tool": "opn_draft_discard",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000",
    "versi": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{message, id, draftNumber, status: 'Discarded', versi}. Pakai versi itu untuk membukanya l>"
}
```

**Isi hasil:** {message, id, draftNumber, status: 'Discarded', versi}. Pakai versi itu untuk membukanya lagi.

**Efek pembukuan/stok:** Tidak ada efek GL/stok (draf ditandai Discarded).

**Teks konfirmasi:** Buang draf stok opname {id}? Hitungannya tetap tersimpan dan bisa dibuka lagi.

**Error umum**

- 409 OPNAME_DRAFT_CHANGED: draf berubah sejak versi itu; baca ulang, jangan membuang hitungan yang belum Anda lihat
- 404: draf opname tidak ditemukan
- 409 OPNAME_DRAFT_NOT_EDITABLE: draf sudah diposting atau dibuang

**Tool terkait:** [`opn_draft_list`](#opn_draft_list), [`opn_draft_update`](#opn_draft_update)

### opn_draft_get

**Ringkasan:** Isi satu draf Stok Opname. Stok sistem per tanggal opname dihitung ulang tiap kali dibaca: baris yang stoknya berubah sejak dihitung ditandai `berubah`, dengan nilai lama (expectedSystemStock) dan baru (systemStock). Hitungan fisiknya tidak diubah. `diubahOleh` di tiap baris menyebut siapa yang terakhir menambah atau mengubahnya: orang lain juga bisa mengubah draf ini. `riwayat` menyebut perubahan baris dan tanggal, dengan versi sebelum perubahan itu.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_opname` atau `stock_opname_draft` / `view`)
- **Handler:** `GET /api/stock-opname/drafts/:id` (src/routes/stockOpnameDrafts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | UUID draf opname. |
| `page` | query | `number` | tidak | Halaman baris. Kosong = semua baris; untuk draf lebih dari 100 baris selalu kirim page. |
| `limit` | query | `number` | tidak | Baris per halaman bila page dikirim (default dan maks 100). |

**Contoh pemanggilan**

```json
{
  "tool": "opn_draft_get",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{id, draftNumber, date, warehouse, status, versi, notes, lastError, postedOpnameId, create>"
}
```

**Isi hasil:** {id, draftNumber, date, warehouse, status, versi, notes, lastError, postedOpnameId, createdBy, updatedBy, lewatAira, jumlahBaris, jumlahBerubah, items:[{itemId, code, name, unit, actualStock, expectedSystemStock, systemStock, berubah, recheckedAt, notes, diubahOleh}], jumlahRiwayat, riwayat:[{versi, barisDitambah, barisBerubah, barisDihapus, tanggalSebelumnya, oleh, pada}]}. `riwayat`: 20 perubahan terakhir pada baris atau tanggal draf; `versi` di situ bisa dikirim sebagai kembalikanVersi. `tanggalSebelumnya` hanya terisi bila tanggal opname diganti; tanggal tidak ikut dikembalikan. Baris `berubah` tampil paling atas. Draf yang sudah diposting tidak dibandingkan (systemStock null). `lastError`: sebab posting terakhir ditolak. `recheckedAt`: kapan hitungan yang stoknya bergerak dipastikan masih benar.

**Error umum**

- 404: draf opname tidak ditemukan

**Tool terkait:** [`opn_draft_update`](#opn_draft_update), [`opn_draft_recheck`](#opn_draft_recheck), [`opn_draft_post`](#opn_draft_post), [`opn_draft_discard`](#opn_draft_discard), [`opn_system_stock`](#opn_system_stock)

### opn_draft_list

**Ringkasan:** Daftar draf Stok Opname (nomor DSO-...): hitungan yang belum diposting, tanpa barisnya. Paling banyak satu draf terbuka per gudang. Draf yang dibuang hanya tampil dengan status=Discarded.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_opname` atau `stock_opname_draft` / `view`)
- **Handler:** `GET /api/stock-opname/drafts` (src/routes/stockOpnameDrafts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Posted`, `Discarded` | tidak | Draft (terbuka), Posted, atau Discarded (dibuang). Kosong = semua kecuali yang dibuang. |
| `warehouseId` | query | `uuid` | tidak | UUID gudang yang dihitung. |
| `page` | query | `number` | tidak | Halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (default 50, maks 200). |

**Contoh pemanggilan**

```json
{
  "tool": "opn_draft_list",
  "args": {
    "status": "Draft",
    "warehouseId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data:[{id, draftNumber, date, warehouse, status, versi, jumlahBaris, createdBy, updatedBy>"
}
```

**Isi hasil:** {data:[{id, draftNumber, date, warehouse, status, versi, jumlahBaris, createdBy, updatedBy, updatedAt, lewatAira}], total, page, limit}, terbaru dulu. `lewatAira`: ada baris yang dikirim lewat AIRA.

**Error umum**

- 400: status draft tidak dikenal

**Tool terkait:** [`opn_draft_get`](#opn_draft_get), [`opn_draft_create`](#opn_draft_create)

### opn_draft_post

**Ringkasan:** Memposting satu versi draf Stok Opname menjadi Stok Opname final (nomor SO-...), dengan aturan dan hasil yang sama dengan opn_create. Hanya versi yang disebut yang diposting; bila draf berubah sesudahnya, tidak ada yang diposting. Bila stok sistem suatu baris bergerak sejak dihitung, posting berhenti dan menyebut barisnya; drafnya tetap terbuka.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `stock_opname` / `edit`)
- **Handler:** `POST /api/stock-opname/drafts/:id/post` (src/routes/stockOpnameDrafts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | UUID draf opname. |
| `versi` | body | `number` | ya | Versi draf yang isinya sudah Anda baca dan disetujui user (opn_draft_get). Versi lama ditolak dengan daftar perubahannya. |

**Contoh pemanggilan**

```json
{
  "tool": "opn_draft_post",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000",
    "versi": 1
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Posting draf stok opname 00000000-0000-0000-0000-000000000000 versi 1? Stok dan jurnal selisih akan langsung diposting."
}
```

**Isi hasil:** 201 objek opname (status Submitted) dengan nomor SO-... dan baris item, ditambah draft {id, draftNumber, status: 'Posted', versi}.

**Efek pembukuan/stok:** Sama dengan opn_create. Per baris berselisih (stok aktual - stok sistem per tanggal opname): SM AdjustmentIn/Out di gudang opname, bertanggal opname. Lewat buku nilai persediaan: surplus bernilai qty x rata-rata (ikut rata-rata), defisit dinilai dari buku nilai. GL lewat jalur posting bersama (sumber Dokumen sistem, nomor JV-<nomor opname>): surplus = DR Persediaan (akun item atau 1.4.0) / CR Selisih Persediaan (INVENTORY_VARIANCE); defisit = DR Selisih Persediaan / CR Persediaan. Baris tanpa selisih hanya disimpan, tanpa pergerakan dan jurnal.

**Teks konfirmasi:** Posting draf stok opname {id} versi {versi}? Stok dan jurnal selisih akan langsung diposting.

**Prasyarat**

- Semua barang yang perlu sudah dihitung, dan jumlahBerubah = 0 di opn_draft_get.
- Tahun fiskal aktif untuk tanggal opname.
- Tidak ada sesi opname berstatus Draft lain (Stok Opname lama, bukan draf DSO).
- Akun Selisih Persediaan (INVENTORY_VARIANCE) dipetakan ke akun rinci tersendiri, bukan akun grup atau akun Pembulatan.

**Error umum**

- 409 OPNAME_DRAFT_CHANGED: draf berubah sejak versi itu; respons memuat versi sekarang, `perubahan` [{itemId, itemName, sebelum, sekarang, diubahOleh}] (maks 100), dan tanggalSebelumnya. Sampaikan perubahannya ke user sebelum memposting versi baru
- 409 OPNAME_DRAFT_RECHECK_REQUIRED: stok sistem berubah sejak dihitung; respons memuat jumlahBerubah dan items [{itemId, itemName, actualStock, expectedSystemStock, systemStock}] (maks 100). Tanyakan tiap barisnya: opn_draft_recheck bila hitungan fisiknya masih benar, opn_draft_update bila dihitung ulang
- 409 OPNAME_DRAFT_NOT_EDITABLE: draf sudah diposting (pesan menyebut nomor SO-nya) atau dibuang
- 404: draf opname tidak ditemukan
- 400: draf belum punya baris
- 400: tidak ada tahun fiskal aktif
- 400: masih ada stok opname Draft
- 409 OPNAME_LATER_COUNT_EXISTS: item sudah dihitung di stok opname aktif gudang yang sama bertanggal sesudahnya; batalkan stok opname itu dulu (nomornya ada di pesan), lalu hitung ulang
- 400 STOCK_INSUFFICIENT: opname bertanggal mundur yang defisitnya melebihi stok gudang saat ini
- 400 INVENTORY_VARIANCE_UNSAFE: akun Selisih Persediaan dipetakan ke akun grup atau sama dengan akun Pembulatan
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 400: gudang tidak aktif

**Tool terkait:** [`opn_draft_get`](#opn_draft_get), [`opn_draft_recheck`](#opn_draft_recheck), [`opn_draft_update`](#opn_draft_update), [`opn_get`](#opn_get), [`opn_cancel`](#opn_cancel)

### opn_draft_recheck

**Ringkasan:** Memastikan hitungan fisik baris draf Stok Opname yang `berubah` masih benar walau stok sistemnya bergerak: mulai sekarang baris itu dibandingkan dengan stok sistem yang baru, `actualStock` tidak berubah. Hanya sesudah user memastikannya. Bila barangnya dihitung ulang, pakai opn_draft_update. Menaikkan versi.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_opname` atau `stock_opname_draft` / `edit`)
- **Handler:** `POST /api/stock-opname/drafts/:id/recheck` (src/routes/stockOpnameDrafts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | UUID draf opname. |
| `versi` | body | `number` | ya | Versi draf yang Anda baca terakhir (opn_draft_get). |
| `items` | body | `array<object>` | ya | Baris yang hitungannya masih benar (maks 1000 per permintaan). |
| `items[].itemId` | body | `uuid` | ya | UUID item yang barisnya dipastikan. |
| `items[].systemStock` | body | `number` | ya | Stok sistem baru yang ditunjukkan ke user (systemStock dari opn_draft_get). Bila sudah bergerak lagi, permintaan ditolak. |

**Contoh pemanggilan**

```json
{
  "tool": "opn_draft_recheck",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000",
    "versi": 1,
    "items": [
      {
        "itemId": "00000000-0000-0000-0000-000000000000",
        "systemStock": 1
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
  "data": "<Sama dengan opn_draft_update: kepala draf dengan versi baru, dan `items` hanya baris yang >"
}
```

**Isi hasil:** Sama dengan opn_draft_update: kepala draf dengan versi baru, dan `items` hanya baris yang dikirim (recheckedAt terisi, berubah false; diubahOleh tetap nama yang menghitungnya).

**Efek pembukuan/stok:** Tidak ada efek GL/stok (hanya isi draf; baris lama tersimpan di riwayat draf).

**Teks konfirmasi:** Pastikan {items} hitungan di draf stok opname {id} masih benar terhadap stok sistem yang baru?

**Error umum**

- 409 OPNAME_DRAFT_CHANGED: draf sudah diubah sejak versi itu; respons memuat versi sekarang dan `perubahan`, baca ulang lewat opn_draft_get
- 409 OPNAME_DRAFT_RECHECK_REQUIRED: stok sistem baris itu bukan lagi angka yang dikirim; respons memuat items [{itemId, itemName, actualStock, expectedSystemStock, systemStock}], tanyakan lagi ke user dengan angka baru
- 409 OPNAME_DRAFT_NOT_EDITABLE: draf sudah diposting atau dibuang
- 404: draf opname tidak ditemukan
- 400: item tidak ada di draf / muncul dua kali

**Tool terkait:** [`opn_draft_get`](#opn_draft_get), [`opn_draft_update`](#opn_draft_update), [`opn_draft_post`](#opn_draft_post)

### opn_draft_update

**Ringkasan:** Mengubah draf Stok Opname: menambah atau mengganti baris, menghapus baris, mengganti tanggal atau catatan, membuka lagi draf yang dibuang, atau mengembalikan baris yang terlanjur diganti atau dihapus (kembalikanVersi). Hanya baris yang dikirim yang berubah; baris lain tetap. Tiap perubahan menaikkan versi.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** ya (hanya membuat draft / pengajuan pending)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_opname` atau `stock_opname_draft` / `edit`)
- **Handler:** `PATCH /api/stock-opname/drafts/:id` (src/routes/stockOpnameDrafts.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `uuid` | ya | UUID draf opname. |
| `versi` | body | `number` | ya | Versi draf yang Anda baca terakhir (opn_draft_get). Bila draf sudah diubah orang lain, permintaan ditolak. |
| `date` | body | `date` | tidak | Tanggal opname (YYYY-MM-DD). Mengubahnya membandingkan semua baris dengan stok per tanggal baru. |
| `notes` | body | `string` | tidak | Catatan draf (maks 1000 karakter). |
| `items` | body | `array<object>` | tidak | Baris yang ditambah atau diganti (maks 1000 per permintaan). |
| `items[].itemId` | body | `uuid` | ya | UUID item. |
| `items[].actualStock` | body | `number` | ya | Stok fisik hasil hitung (>= 0). Kosong ditolak, tidak dibaca 0. |
| `items[].expectedSystemStock` | body | `number` | ya | Stok sistem per tanggal opname saat baris dihitung (dari opn_system_stock). |
| `items[].notes` | body | `string` | tidak | Catatan baris (maks 200 karakter). Tidak dikirim = catatan lama tetap. |
| `hapusItemIds` | body | `array<uuid>` | tidak | UUID item yang barisnya dihapus dari draf (maks 1000 per permintaan). |
| `bukaLagi` | body | `boolean` | tidak | true = membuka lagi draf yang dibuang, dengan semua hitungannya. |
| `kembalikanVersi` | body | `number` | tidak | Mengembalikan semua baris ke isi draf pada versi itu (lebih kecil dari versi sekarang; lihat `riwayat` di opn_draft_get). Tidak bisa bersama items atau hapusItemIds. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["notes"]`): `notes`

**Contoh pemanggilan**

```json
{
  "tool": "opn_draft_update",
  "args": {
    "id": "00000000-0000-0000-0000-000000000000",
    "versi": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{id, draftNumber, date, warehouse, status, versi, notes, createdBy, updatedBy, jumlahBaris>"
}
```

**Isi hasil:** {id, draftNumber, date, warehouse, status, versi, notes, createdBy, updatedBy, jumlahBaris, items:[{itemId, code, name, unit, actualStock, expectedSystemStock, systemStock, berubah, notes, diubahOleh}]}. `items` hanya memuat baris yang dikirim di permintaan ini; sesudah mengganti tanggal, membuka lagi, atau mengembalikan versi, baca isinya lewat opn_draft_get.

**Efek pembukuan/stok:** Tidak ada efek GL/stok (hanya isi draf; baris lama tersimpan di riwayat draf).

**Teks konfirmasi:** Ubah draf stok opname {id}?

**Error umum**

- 409 OPNAME_DRAFT_CHANGED: draf sudah diubah sejak versi itu; baca ulang lewat opn_draft_get, lalu ulangi hanya perubahan Anda
- 404: draf opname tidak ditemukan
- 409 OPNAME_DRAFT_NOT_EDITABLE: draf sudah diposting atau dibuang
- 409 OPNAME_DRAFT_EXISTS: saat bukaLagi, gudang itu sudah punya draf terbuka lain
- 409: riwayat draf sudah penuh (perubahan berulang); buang drafnya, lalu lanjutkan di draf baru
- 400: tidak ada perubahan yang dikirim
- 400: kembalikanVersi tidak lebih kecil dari versi, atau dikirim bersama items/hapusItemIds
- 400: item tidak ditemukan / muncul dua kali

**Tool terkait:** [`opn_draft_get`](#opn_draft_get), [`opn_draft_recheck`](#opn_draft_recheck), [`opn_draft_post`](#opn_draft_post), [`opn_system_stock`](#opn_system_stock)

### opn_get

**Ringkasan:** Detail satu Stok Opname: item, stok sistem vs stok aktual, selisih, nilai, serta pergerakan stok yang dihasilkan, dengan ringkasan nilai (surplus, defisit, revaluasi, neto) dan cek terhadap jurnalnya.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `stock_opname` / `view`)
- **Handler:** `GET /api/stock-opname/:id` (src/routes/stockOpname.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID stok opname. |

**Contoh pemanggilan**

```json
{
  "tool": "opn_get",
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
  "data": "<Objek opname dengan baris item yang dikirim (systemStock = stok sistem gudang per tanggal >"
}
```

**Isi hasil:** Objek opname dengan baris item yang dikirim (systemStock = stok sistem gudang per tanggal opname, actualStock, difference, unitCost, totalValue = nilai yang diposting, movementId) dan summary {itemsWithDiff, surplusValue, deficitValue, revaluationValue, netValue, totalVariance, journalNet, difference}: netValue = surplus − defisit + revaluasi; journalNet = neto jurnal JV-<nomor> aktif di akun persediaan; difference = netValue − journalNet (0 bila cocok); journalNet dan difference null bila opname tidak Submitted.

**Error umum**

- 404: stok opname tidak ditemukan

**Tool terkait:** [`opn_list`](#opn_list), [`opn_cancel`](#opn_cancel)

### opn_list

**Ringkasan:** Daftar sesi Stok Opname dengan nilai selisih (surplus, defisit, revaluasi, neto) dan jumlah item berselisih per sesi. Filter status, gudang, rentang tanggal, pencarian (nomor/catatan/pembuat).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant (modul `stock_opname` / `view`)
- **Handler:** `GET /api/stock-opname` (src/routes/stockOpname.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled` | tidak | Status opname (Draft, Submitted, Cancelled). |
| `warehouseId` | query | `uuid` | tidak | UUID gudang yang dihitung. |
| `startDate` | query | `date` | tidak | Awal rentang (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Akhir rentang (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor opname, catatan, atau pembuat. |
| `sort` | query | `string` | tidak | date\|opnameNumber; awali '-' untuk menurun. |
| `page` | query | `number` | tidak | Halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (default 20, maks 100). |

**Contoh pemanggilan**

```json
{
  "tool": "opn_list",
  "args": {
    "status": "Draft",
    "warehouseId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data:[opname + itemsWithDiff + surplusValue + deficitValue + revaluationValue + netValue >"
}
```

**Isi hasil:** {data:[opname + itemsWithDiff + surplusValue + deficitValue + revaluationValue + netValue + totalVariance], total, page, limit}. netValue = surplus − defisit + revaluasi (bertanda); totalVariance = jumlah nilai absolut semua baris (bruto, surplus dan defisit dijumlah, bukan neto).

**Tool terkait:** [`opn_get`](#opn_get), [`opn_create`](#opn_create)

### opn_system_stock

**Ringkasan:** Stok sistem per tanggal untuk form Stok Opname: stok tiap item aktif di satu gudang per akhir tanggal tertentu (WIB), ditambah item nonaktif yang masih bersaldo pada tanggal itu. Nilainya dikirim balik sebagai expectedSystemStock di opn_create.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_opname` atau `stock_opname_draft` / `view`)
- **Handler:** `GET /api/stock-opname/system-stock` (src/routes/stockOpname.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `warehouseId` | query | `uuid` | ya | UUID gudang yang dihitung. |
| `date` | query | `date` | tidak | Tanggal opname (YYYY-MM-DD). Default hari ini (WIB). |

**Contoh pemanggilan**

```json
{
  "tool": "opn_system_stock",
  "args": {
    "warehouseId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{warehouseId, date, items:[{itemId, code, name, unit, systemStock}]} urut kode item.>"
}
```

**Isi hasil:** {warehouseId, date, items:[{itemId, code, name, unit, systemStock}]} urut kode item.

**Error umum**

- 400: gudang opname wajib dipilih / tidak ditemukan
- 400: parameter date tidak valid

**Tool terkait:** [`opn_create`](#opn_create), [`opn_list`](#opn_list)

### stf_cancel

**Ringkasan:** Membatalkan Transfer Stok: stok dikembalikan ke gudang asal dan dikurangi dari gudang tujuan, pergerakan terkait ditandai batal, status menjadi Cancelled. Ditolak bila batch TransferIn sudah dipakai pergerakan lain (sourceMovementId) atau stok gudang tujuan kurang dari qty transfer. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `stock_transfer` / `edit`, capability `doc.cancel`)
- **Handler:** `PATCH /api/stock-transfers/:id/cancel` (src/routes/stockTransfers.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID transfer. |
| `allowNegativeStock` | body | `boolean` | tidak | Paksa batal walau stok gudang tujuan jadi minus. Butuh capability inventory.negative_stock dan negativeStockReason minimal 10 karakter. Tidak melewati penolakan batch terpakai. |
| `negativeStockReason` | body | `string` | tidak | Alasan bypass stok minus (wajib bila allowNegativeStock). |

**Contoh pemanggilan**

```json
{
  "tool": "stf_cancel",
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
  "confirm": "Batalkan transfer stok <id>? Stok akan dikembalikan ke gudang asal."
}
```

**Isi hasil:** Transfer dengan status Cancelled.

**Efek pembukuan/stok:** Stok: +qty gudang asal, -qty gudang tujuan, dihitung dari gerakan transfer yang masih aktif; SM transfer isCancelled. Tidak ada jurnal GL. Bypass stok minus gudang tujuan butuh capability inventory.negative_stock (tanpa itu 403).

**Teks konfirmasi:** Batalkan transfer stok {id}? Stok akan dikembalikan ke gudang asal.

**Prasyarat**

- Tahun buku tanggal transfer masih terbuka.
- User memiliki capability doc.cancel.
- Barang yang diterima gudang tujuan belum dipakai.

**Error umum**

- 400: transfer sudah dibatalkan (juga hasil klik ganda/retry: permintaan kedua menunggu yang pertama selesai; tidak ada yang dibalik dua kali)
- 404: transfer tidak ditemukan
- 400 TRANSFER_CANCEL_BATCH_USED: barang dari gudang tujuan sudah dipakai transaksi lain yang memilih batch transfer ini; batalkan transaksi itu dulu
- 400 TRANSFER_CANCEL_INSUFFICIENT_STOCK: stok gudang tujuan kurang dari qty transfer; batalkan transaksi yang memakai barangnya dulu
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 409 TRANSFER_CANCEL_INCOMPLETE: sebagian gerakan stok transfer ini pernah dibatalkan per baris (data lama); transfer tidak dibalik, koreksi stok gudang lewat Penyesuaian Stok
- 400 PERIOD_CLOSED: tahun buku tertutup, koreksi lewat jurnal manual di periode berjalan
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci
- 403: tanpa capability doc.cancel, atau allowNegativeStock tanpa inventory.negative_stock

**Tool terkait:** [`stf_get`](#stf_get)

### stf_create

**Ringkasan:** Membuat dan langsung memposting Transfer Stok antar gudang (tidak ada tahap draft): stok gudang asal berkurang, gudang tujuan bertambah, dua pergerakan TransferOut/TransferIn tercatat. Stok total item tidak berubah dan tidak ada jurnal.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_transfer` / `edit`)
- **Handler:** `POST /api/stock-transfers` (src/routes/stockTransfers.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | body | `date` | ya | Tanggal transfer (YYYY-MM-DD). |
| `fromWarehouseId` | body | `uuid` | ya | UUID gudang asal (aktif). |
| `toWarehouseId` | body | `uuid` | ya | UUID gudang tujuan (aktif, harus beda dari asal). |
| `notes` | body | `string` | tidak | Catatan bebas. |
| `nomorMobil` | body | `string` | tidak | Plat kendaraan (untuk cetak SJG). |
| `driverName` | body | `string` | tidak | Nama supir. |
| `recipientName` | body | `string` | tidak | Nama penerima. |
| `items` | body | `array<object>` | ya | Baris: [{itemId, quantity, description?, sourceMovementId?(batch)}]. |
| `items[].itemId` | body | `uuid` | ya |  |
| `items[].quantity` | body | `number` | ya |  |
| `items[].description` | body | `string` | tidak |  |
| `items[].sourceMovementId` | body | `uuid` | tidak | Phase 5: optional batch picker — lock unitCost to a specific inbound batch |

**Contoh pemanggilan**

```json
{
  "tool": "stf_create",
  "args": {
    "date": "2026-01-31",
    "fromWarehouseId": "00000000-0000-0000-0000-000000000000",
    "toWarehouseId": "00000000-0000-0000-0000-000000000000",
    "items": [
      {
        "itemId": "00000000-0000-0000-0000-000000000000",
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
  "confirm": "Transfer stok dari gudang 00000000-0000-0000-0000-000000000000 ke 00000000-0000-0000-0000-000000000000 tanggal 2026-01-31? Stok akan langsung berpindah."
}
```

**Isi hasil:** 201 transfer (status Submitted) dengan nomor transfer dan item.

**Efek pembukuan/stok:** Stok: -qty di gudang asal, +qty di gudang tujuan (SM TransferOut/TransferIn berpasangan, biaya satuan = WAC item atau biaya batch terpilih). Tidak ada jurnal GL (akun persediaan sama, net nol); WAC tidak berubah.

**Teks konfirmasi:** Transfer stok dari gudang {fromWarehouseId} ke {toWarehouseId} tanggal {date}? Stok akan langsung berpindah.

**Prasyarat**

- Stok di gudang asal cukup untuk setiap item.
- Tahun fiskal aktif untuk tanggal transfer.

**Error umum**

- 400: gudang asal dan tujuan tidak boleh sama
- 400 STOCK_INSUFFICIENT: stok item di gudang asal tidak cukup (baris item yang sama dijumlah)
- 409 STOCK_BUSY: stok item ini sedang diproses transaksi lain lebih dari 5 detik; coba lagi sebentar lagi
- 400: gudang tidak aktif
- 400 PERIOD_LOCKED: tanggal dokumen pada atau sebelum tanggal kunci periode bulanan (period_lock_get); minta pemegang hak period.lock memundurkan kunci

**Tool terkait:** [`stf_get`](#stf_get), [`stf_cancel`](#stf_cancel), [`wh_stock_snapshot`](#wh_stock_snapshot)

### stf_get

**Ringkasan:** Detail satu Transfer Stok: gudang asal/tujuan, item beserta kuantitas dan biaya, data pengiriman (nomor mobil, supir, penerima), status, waktu cetak.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_transfer` / `view`)
- **Handler:** `GET /api/stock-transfers/:id` (src/routes/stockTransfers.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID transfer stok. |

**Contoh pemanggilan**

```json
{
  "tool": "stf_get",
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
  "data": "<Objek transfer lengkap.>"
}
```

**Isi hasil:** Objek transfer lengkap.

**Error umum**

- 404: transfer tidak ditemukan

**Tool terkait:** [`stf_list`](#stf_list), [`stf_cancel`](#stf_cancel)

### stf_list

**Ringkasan:** Daftar Transfer Stok antar gudang (Surat Jalan Antar Gudang) dengan gudang asal/tujuan, item, dan pembuat. Filter status, gudang (asal atau tujuan), rentang tanggal, pencarian (nomor, catatan, kendaraan, supir, penerima, nama gudang).

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_transfer` / `view`)
- **Handler:** `GET /api/stock-transfers` (src/routes/stockTransfers.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `status` | query | enum: `Draft`, `Submitted`, `Cancelled` | tidak | Status transfer: Draft, Submitted, atau Cancelled (transfer yang dibuat via API langsung Submitted). |
| `warehouseId` | query | `uuid` | tidak | UUID gudang (asal ATAU tujuan). |
| `startDate` | query | `date` | tidak | Awal rentang (YYYY-MM-DD). |
| `endDate` | query | `date` | tidak | Akhir rentang (YYYY-MM-DD). |
| `search` | query | `string` | tidak | Cari nomor/catatan/kendaraan/supir/penerima/gudang. |
| `sort` | query | `string` | tidak | date\|transferNumber; awali '-' untuk menurun. |
| `page` | query | `number` | tidak | Halaman. |
| `limit` | query | `number` | tidak | Baris per halaman (default 50, maks 200). |

**Contoh pemanggilan**

```json
{
  "tool": "stf_list",
  "args": {
    "status": "Draft",
    "warehouseId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data:[transfer + gudang + items + user], total, page, limit}.>"
}
```

**Isi hasil:** {data:[transfer + gudang + items + user], total, page, limit}.

**Tool terkait:** [`stf_get`](#stf_get), [`stf_create`](#stf_create)

### stf_mark_printed

**Ringkasan:** Menandai SJG (Surat Jalan Antar Gudang) sudah dicetak dengan mengisi printedAt = sekarang. Hanya penanda, tidak berefek ke stok.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_transfer` / `edit`)
- **Handler:** `POST /api/stock-transfers/:id/mark-printed` (src/routes/stockTransfers.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID transfer. |

**Contoh pemanggilan**

```json
{
  "tool": "stf_mark_printed",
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
  "confirm": "Tandai transfer <id> sudah dicetak?"
}
```

**Isi hasil:** Transfer dengan printedAt terisi.

**Efek pembukuan/stok:** Tidak ada efek GL/stok.

**Teks konfirmasi:** Tandai transfer {id} sudah dicetak?

### stf_update

**Ringkasan:** Mengubah data header pengiriman transfer (catatan, nomor mobil, supir, penerima) pada transfer berstatus Submitted. Tidak mengubah item/kuantitas dan tidak berefek ke stok.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `stock_transfer` / `edit`)
- **Handler:** `PATCH /api/stock-transfers/:id` (src/routes/stockTransfers.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID transfer. |
| `notes` | body | `string` | tidak | Catatan. |
| `nomorMobil` | body | `string` | tidak | Plat kendaraan. |
| `driverName` | body | `string` | tidak | Nama supir. |
| `recipientName` | body | `string` | tidak | Nama penerima. |

**Contoh pemanggilan**

```json
{
  "tool": "stf_update",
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
  "confirm": "Ubah data pengiriman transfer <id>?"
}
```

**Isi hasil:** Transfer setelah diperbarui.

**Efek pembukuan/stok:** Tidak ada efek GL/stok (hanya metadata cetak).

**Teks konfirmasi:** Ubah data pengiriman transfer {id}?

**Prasyarat**

- Transfer berstatus Submitted.

**Error umum**

- 400: hanya transfer Submitted yang bisa diedit
- 404: transfer tidak ditemukan

### wh_create

**Ringkasan:** Membuat gudang baru (kode otomatis huruf besar, nama, lokasi). Bila isDefault=true, gudang default lama dilepas.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `warehouse` / `edit`)
- **Handler:** `POST /api/warehouses` (src/routes/warehouses.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `code` | body | `string` | ya | Kode. |
| `name` | body | `string` | ya | Nama. |
| `location` | body | `string` | tidak |  |
| `description` | body | `string` | tidak | Keterangan. |
| `isActive` | body | `boolean` | tidak | Status aktif. |
| `isDefault` | body | `boolean` | tidak | true = jadikan gudang default (menggantikan default lama). |
| `sortOrder` | body | `number` | tidak | Urutan tampil. |

**Contoh pemanggilan**

```json
{
  "tool": "wh_create",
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
  "confirm": "Buat gudang <code> - <name>?"
}
```

**Isi hasil:** Gudang yang dibuat (201).

**Efek pembukuan/stok:** Tidak ada efek GL/stok (hanya master).

**Teks konfirmasi:** Buat gudang {code} - {name}?

**Error umum**

- 409/400: kode gudang sudah ada

**Tool terkait:** [`wh_update`](#wh_update)

### wh_delete

**Ringkasan:** Menghapus permanen gudang. Ditolak bila gudang default, masih punya saldo stok, atau punya riwayat pergerakan/transfer (nonaktifkan saja). Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `warehouse` / `edit`, capability `doc.cancel`)
- **Handler:** `DELETE /api/warehouses/:id` (src/routes/warehouses.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID gudang. |

**Contoh pemanggilan**

```json
{
  "tool": "wh_delete",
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
  "confirm": "HAPUS permanen gudang <id>?"
}
```

**Isi hasil:** {success:true}.

**Efek pembukuan/stok:** Tidak ada jurnal; hard delete gudang + baris saldo stok nol.

**Teks konfirmasi:** HAPUS permanen gudang {id}?

**Prasyarat**

- User memiliki capability doc.cancel.
- Gudang bukan default, tanpa saldo, tanpa riwayat.

**Error umum**

- 400: gudang default tidak bisa dihapus
- 400: masih punya saldo / riwayat transaksi
- 404: gudang tidak ditemukan
- 403: tanpa capability doc.cancel

### wh_get

**Ringkasan:** Detail satu gudang beserta rincian stok per item yang saldonya tidak nol (kode, nama, satuan, biaya rata-rata, kategori), urut dari stok terbesar.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `warehouse` / `view`)
- **Catatan akses:** GET terbuka untuk semua user login. Lewat AIRA butuh izin lihat modul warehouse: isinya data kerja modul gudang, termasuk stok.
- **Handler:** `GET /api/warehouses/:id` (src/routes/warehouses.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID gudang. |

**Contoh pemanggilan**

```json
{
  "tool": "wh_get",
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
  "data": "<Objek gudang + stocks:[{item, currentStock}].>"
}
```

**Isi hasil:** Objek gudang + stocks:[{item, currentStock}].

**Error umum**

- 404: gudang tidak ditemukan

### wh_list

**Ringkasan:** Daftar gudang (kode, nama, lokasi, default, aktif, urutan) dengan jumlah item bersaldo dan total kuantitas stok per gudang.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `warehouse` / `view`)
- **Catatan akses:** GET data referensi terbuka untuk semua user login. Lewat AIRA butuh izin lihat modul warehouse: isinya data kerja modul gudang, termasuk stok.
- **Handler:** `GET /api/warehouses` (src/routes/warehouses.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `active` | query | `string` | tidak | 'true' = hanya aktif, 'false' = hanya nonaktif, kosong = semua. |

**Contoh pemanggilan**

```json
{
  "tool": "wh_list",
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
  "data": "<{data:[gudang + itemCount + totalStock]}.>"
}
```

**Isi hasil:** {data:[gudang + itemCount + totalStock]}.

**Tool terkait:** [`wh_get`](#wh_get), [`wh_stock_snapshot`](#wh_stock_snapshot)

### wh_stock_snapshot

**Ringkasan:** Snapshot stok per gudang 'as of' akhir tanggal tertentu (WIB): kuantitas dari riwayat pergerakan stok, nilai dari buku nilai persediaan per tanggal itu (bukan rata-rata hari ini). Nilai barang per gudang mengikuti porsi kuantitasnya. Gudang nonaktif yang masih bersaldo pada tanggal itu ikut tampil. Berguna untuk stok dan nilai historis atau unduh stok akhir periode.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `warehouse` / `view`)
- **Catatan akses:** GET terbuka untuk semua user login. Lewat AIRA butuh izin lihat modul warehouse: isinya data kerja modul gudang, termasuk stok.
- **Handler:** `GET /api/warehouses/stock-snapshot` (src/routes/warehouses.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `date` | query | `date` | tidak | Tanggal snapshot (YYYY-MM-DD). Default hari ini. |
| `warehouseIds` | query | `string` | tidak | Opsional: daftar UUID gudang dipisah koma. |

**Contoh pemanggilan**

```json
{
  "tool": "wh_stock_snapshot",
  "args": {
    "date": "2026-01-31",
    "warehouseIds": "<warehouseIds>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{asOfDate, warehouses:[{warehouseId, code, name, isActive, items:[{itemId, code, name, uni>"
}
```

**Isi hasil:** {asOfDate, warehouses:[{warehouseId, code, name, isActive, items:[{itemId, code, name, unit, qty, averageCost, value, valueStatus?, valueAvailableFrom?}], totalValue, itemCount}], grandTotalValue, unassignedValue, valuationNote}. averageCost = nilai buku / stok item per tanggal itu. Tanggal sebelum nilai awal buku nilai item: value dan averageCost null, valueStatus VALUATION_BEFORE_BASELINE, valueAvailableFrom = tanggal pertama nilainya tersedia; qty tetap tepat.

**Error umum**

- 400: parameter date tidak valid

**Tool terkait:** [`wh_list`](#wh_list), [`inv_items_list`](#inv_items_list), [`inv_item_stock_card`](#inv_item_stock_card)

### wh_update

**Ringkasan:** Mengubah data gudang (kode, nama, lokasi, deskripsi, aktif, default, urutan). Menjadikan default akan melepas default lama. Menonaktifkan gudang ditolak bila masih ada stok (termasuk negatif) di gudang itu (WAREHOUSE_HAS_STOCK) atau bila gudang itu default (WAREHOUSE_IS_DEFAULT). Gudang default tidak bisa dilepas lewat isDefault=false; jadikan gudang lain default (WAREHOUSE_IS_DEFAULT). Gudang default harus aktif: menjadikan gudang nonaktif sebagai default juga ditolak (WAREHOUSE_IS_DEFAULT). Bila gudang sedang dipakai transaksi stok, hasilnya WAREHOUSE_BUSY; coba lagi.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `warehouse` / `edit`)
- **Handler:** `PUT /api/warehouses/:id` (src/routes/warehouses.ts)
- **Status default:** aktif (dapat dinonaktifkan per tool di Settings → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | UUID gudang. |
| `code` | body | `string` | tidak | Kode. |
| `name` | body | `string` | tidak | Nama. |
| `location` | body | `string` | tidak |  |
| `description` | body | `string` | tidak | Keterangan. |
| `isActive` | body | `boolean` | tidak | false = nonaktifkan (disarankan ketimbang menghapus gudang berriwayat); ditolak bila gudang masih bersaldo atau default. |
| `isDefault` | body | `boolean` | tidak |  |
| `sortOrder` | body | `number` | tidak |  |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["location"]`): `location`, `description`

**Contoh pemanggilan**

```json
{
  "tool": "wh_update",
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
  "confirm": "Ubah gudang <id>?"
}
```

**Isi hasil:** Gudang setelah diperbarui.

**Efek pembukuan/stok:** Tidak ada efek GL/stok.

**Teks konfirmasi:** Ubah gudang {id}?

**Error umum**

- 400: gudang tidak ditemukan
- 400: WAREHOUSE_HAS_STOCK: gudang masih punya stok
- 400: WAREHOUSE_IS_DEFAULT: gudang default tidak bisa dinonaktifkan atau dilepas dari status default
- 400: WAREHOUSE_BUSY: gudang sedang dipakai transaksi stok, coba lagi

