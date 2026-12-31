Toolset **persediaan** memberi AIRA kemampuan membaca dan mengubah data stok: master item, gudang, kartu stok (mutasi stok, juga kartu stok bernilai per item `inv_item_stock_card`), transfer antar gudang, stok opname, serta dasbor persediaan. Semua pembacaan aman dipanggil otomatis; setiap tool yang mengubah stok atau jurnal diklasifikasikan `critical` karena efeknya langsung (tidak ada tahap draft pada mutasi stok dan transfer; `opn_create` juga langsung final, hitungan opname yang belum selesai disimpan sebagai draft lewat `opn_draft_*`).

### Alur bisnis

Persediaan dicatat di tiga lapis:

| Lapis | Tabel (konsep) | Isi |
|-------|----------------|-----|
| Master item | `InventoryItem` | kode, nama, satuan, kategori, `minimumStock`, `averageCost` (HPP rata-rata/HPP), `currentStock` (total semua gudang, denormalisasi), `accountId` (akun persediaan, kosong = 1.4.0) |
| Saldo per gudang | `InventoryStock` (item x gudang) | `currentStock` per gudang. Biaya (HPP rata-rata) tetap satu angka per item untuk semua gudang. |
| Kartu stok | `StockMovement` (nomor `SM-...`) | tiap perubahan stok: jenis `In`, `Out`, `AdjustmentIn`, `AdjustmentOut`, `TransferIn`, `TransferOut`; `quantity`, `unitCost`, `totalValue`, `referenceType/Id` (dokumen asal), `isCancelled`, `journalEntryId` |

Sumber mutasi stok (siapa yang menghasilkan SM):

1. **Pembelian**: STT (penerimaan barang) = stok masuk + akrual hutang. Invoice Pembelian tidak menambah stok; ia hanya bisa mengoreksi nilainya (lihat toolset pembelian).
2. **Penjualan**: Surat Jalan (DO) = stok keluar dan jurnal HPP (atau beban sampel, sumbangan, pengganti) sebesar nilai yang keluar. Invoice tidak menggerakkan stok.
3. **Produksi**: `ProductionRun` = bahan input keluar, produk output masuk (lihat toolset produksi).
4. **Manual** (`inv_mov_create`): koreksi dan pemakaian lain. Stok awal diimpor orang di halaman Persediaan, bukan lewat tool.
5. **Transfer antar gudang** (`stf_create`): `TransferOut` + `TransferIn` berpasangan.
6. **Stok opname** (`opn_system_stock` lalu `opn_create`): penyesuaian selisih fisik vs stok sistem per tanggal opname, satu gudang per sesi.

Mutasi yang lahir dari dokumen lain (STT/GoodsReceipt, ProductionRun) **tidak boleh diubah/dibatalkan per baris** lewat `inv_mov_update` / `inv_mov_cancel`; koreksi dilakukan di dokumen sumbernya.

Status dokumen:
- **Transfer stok**: `Submitted` (langsung saat dibuat) -> `Cancelled`. Enum `DocumentStatus` memang punya `Draft`, tetapi API tidak membuat draft transfer.
- **Stok opname**: `Submitted` (langsung final saat dibuat) -> `Cancelled`. `Draft` ada di enum, tetapi pembuatan lewat API sekali jalan; bila ada sesi `Draft` lama, pembuatan baru ditolak.
- **Draft opname** (`DSO-...`, terpisah dari `StockOpname`): `Draft` (terbuka) -> `Posted` (menjadi satu stok opname `SO-...`, tidak bisa dibuka lagi) atau `Discarded` (dibuang, bisa dibuka lagi). Selama belum diposting tidak menyentuh stok, jurnal, atau nomor `SO`, dan tidak menghalangi opname di gudang mana pun.
- **Mutasi stok**: aktif atau `isCancelled=true` (tidak ada status Draft).
- **Gudang/Item**: `isActive` true/false; gudang punya satu `isDefault`.

### Aturan posting

Kunci ringkas: **stok bergerak = SM**, **jurnal hanya bila ada nilai uang yang berpindah akun**.

| Tool | Efek stok | Efek Buku Besar | Efek HPP Rata-rata |
|------|-----------|---------|----------|
| `inv_mov_create` In/AdjustmentIn | + qty (gudang & total) | DR Persediaan (akun item / 1.4.0) / CR akun lawan (wajib); `unitCost` wajib > 0 (`MANUAL_IN_ZERO_COST`), akun lawan wajib (`OFFSET_REQUIRED`) | dihitung ulang: `(stok x WAC lama + qty x unitCost) / (stok + qty)` |
| `inv_mov_create` Out/AdjustmentOut | - qty (ditolak `STOCK_INSUFFICIENT` bila stok gudang < qty) | DR akun lawan (bawaan Selisih Persediaan, peran `INVENTORY_VARIANCE`) / CR Persediaan sebesar qty x HPP rata-rata item; `unitCost` dari input diabaikan | tidak berubah |
| `inv_mov_update` | batal lama + buat baru | jurnal lama dibatalkan, jurnal baru diposting; bila barangnya sudah keluar sesudahnya, satu jurnal koreksi nilai (Persediaan lawan COGS) | baris lama dibalik sebesar nilainya di buku nilai (dengan koreksi nilai bila barangnya sudah keluar), baris baru diposting; COGS backfill diselesaikan ulang |
| `inv_mov_cancel` | dibalik | jurnal terkait Cancelled, saldo akun dikurangi per baris jurnal; bila barangnya sudah keluar sesudahnya, satu jurnal koreksi nilai (Persediaan lawan COGS) | baris dibalik sebesar nilainya di buku nilai (dengan koreksi nilai bila barangnya sudah keluar); COGS backfill dibalik |
| `stf_create` | - qty gudang asal, + qty gudang tujuan; total item tetap | **tidak ada** (akun persediaan sama, net nol) | tidak berubah |
| `stf_cancel` | dibalik | tidak ada | tidak berubah |
| `opn_create` | disesuaikan = stok aktual - stok sistem gudang per tanggal opname, bertanggal opname | lewat jalur posting bersama (`JV-<nomor opname>`, sumber Dokumen sistem): surplus DR Persediaan sebesar qty x rata-rata, defisit CR Persediaan sebesar nilai dari buku nilai persediaan. Lawannya per baris: bagian dalam batas susut wajar ke HPP; kekurangan di atasnya ke Kehilangan Persediaan (peran `INVENTORY_LOSS`); kelebihan di atasnya ke Selisih Persediaan (peran `INVENTORY_VARIANCE`) | surplus ikut rata-rata; tidak ada revaluasi lewat opname (`unitCost` ditolak) |
| `opn_draft_post` | sama dengan `opn_create` untuk isi draft yang sama | sama dengan `opn_create` | sama dengan `opn_create` |
| `opn_cancel` | dibalik | jurnal `JV-<nomor opname>` Cancelled; bila barang item sudah keluar sejak opname, jurnal koreksi nilai DR/CR Persediaan lawan HPP bertanggal hari pembatalan | semua baris opname dibalik persis sebesar nilainya, lalu koreksi nilai (true-up) dan sapu sisa nilai saat stok 0 ke HPP; `OPNAME_LEGACY_REVALUATION` untuk opname lama yang revaluasinya dijurnal tanpa baris `Revaluation` |

Aturan wajib:
- Setiap jurnal harus seimbang (debit = kredit); sistem menjaga ini, AIRA tidak perlu menghitung manual.
- Tanggal transaksi harus jatuh di **tahun fiskal yang belum ditutup** (jika tidak: 400 "Tidak ada tahun fiskal aktif").
- Nilai uang dibulatkan 2 desimal; kuantitas sampai 3 desimal.
- Akun sistem 1.4.0 (Persediaan Umum) dan 3.1 (Ekuitas Saldo Awal) tidak boleh diubah (lihat CLAUDE.md).

### Master barang dan gudang

- `inv_item_create` membuat barang (kode unik, stok 0, tanpa jurnal); cari dulu dengan `inv_items_list` supaya tidak ganda. `wh_create` membuat gudang; `isDefault` true melepas gudang bawaan yang lama.
- `stf_mark_printed` hanya mengisi tanda sudah dicetak pada Surat Jalan Antar Gudang.

### Persetujuan

- Stok opname (`opn_create`, `opn_draft_post`) dari peran tanpa `approval.bypass` masuk antrian persetujuan tipe `StockOpname` (HTTP 202); stok baru berubah saat disetujui. Bila stoknya bergerak selagi menunggu, persetujuannya ditolak: hitung ulang, lalu ajukan lagi.
- Mutasi manual dan transfer tidak memakai antrian persetujuan dokumen; keamanannya lewat izin RBAC modul (`inventory`, `stock_transfer`) dan capability.
- Capability yang relevan: `doc.cancel` (wajib untuk `inv_mov_update`, `inv_mov_cancel`, `stf_cancel`, `opn_cancel`, `wh_delete`), `inventory.negative_stock` (izin melewati validasi stok minus; dipakai di produksi/penjualan, bukan di mutasi manual).
- Lewat AIRA, tool `critical` di toolset ini menunggu persetujuan manusia di level Standar dan dijalankan langsung di level Langsung.
- `stf_cancel` ditolak bila stok gudang tujuan kurang dari qty transfer (`TRANSFER_CANCEL_INSUFFICIENT_STOCK`), atau batch-nya sudah dipakai transaksi lain.

### Barang titipan Customer

Barang titipan adalah milik Customer: tercatat sebagai barang tersendiri per pemilik (`consignmentOwnerId`), tidak menambah nilai persediaan perusahaan, dan tidak bisa dicampur dengan barang sendiri dalam satu dokumen.

- Masuk: STT dengan `isCustomerOwned: true`. Keluar kembali: Surat Jalan `noteType: CONSIGNMENT_RETURN` (toolset penjualan).
- Diolah: produksi dengan `consignmentOwnerId` (toolset produksi). Dihitung: opname dengan `ownerPartyId`, terpisah dari opname barang sendiri; setiap selisihnya butuh alasan.

### Status PPN barang

`vatStatus` menentukan tarif bila baris dokumen tidak menyebutnya: `TAXABLE` kena PPN, `EXEMPT` dibebaskan, `NOT_TAXABLE` tidak kena, kosong = belum diisi. Cari yang kosong dengan `inv_items_list` `vatStatus=empty`; isi beberapa sekaligus dengan `inv_items_vat_status`. Statusnya dari pengguna, jangan ditebak dari nama barang.

### Jebakan umum

1. **Stok total vs per gudang**. `inv_items_list` tanpa `warehouseId` menampilkan total semua gudang; dengan `warehouseId` menampilkan saldo gudang itu (0 bila tak ada baris). Jangan menjumlah ulang sendiri.
2. **Harga stok masuk dan keluar**. Stok masuk manual (`In`, `AdjustmentIn`, termasuk "barang ditemukan") wajib `unitCost` > 0 (`MANUAL_IN_ZERO_COST`). Stok keluar (`Out`, `AdjustmentOut`) selalu dinilai dari nilai persediaan item saat disimpan (bagian nilai sebanding qty, sisa penuh bila stok habis); `unitCost` yang dikirim diabaikan, jadi jangan menjanjikan nilai lain kepada pengguna. Stok awal diisi lewat impor stok awal dan dijurnal sebesar nilai yang sama.
3. **Akun lawan**. Stok masuk wajib `offsetAccountId` (`OFFSET_REQUIRED`); tidak ada lagi bawaan Ekuitas Saldo Awal 3.1. Stok keluar tanpa akun lawan dibukukan ke akun Selisih Persediaan (peran `INVENTORY_VARIANCE`); selama peran itu dipetakan ke akun grup atau ke akun yang sama dengan akun Pembulatan, sistem menolak (`INVENTORY_VARIANCE_UNSAFE`) dan Pemeriksaan Sistem memberi peringatan "Akun Selisih Persediaan tersendiri". Akun lawan yang ditolak: 3.1 Ekuitas Saldo Awal, akun kontrol (piutang, hutang, uang muka, persediaan, hutang belum ditagih), aset tetap, akumulasi penyusutan, uang jaminan proyek, uang muka karyawan, hutang reimburse karyawan, akun pajak, akun grup, akun nonaktif, dan akun di kelompok persediaan (`STOCK_OFFSET_INVENTORY`).
4. **Edit = batal + buat ulang**. `inv_mov_update` bukan ubah draft; mutasi lama dibatalkan, mutasi baru bernomor SM baru (id baru di respons), dan jurnal lama berstatus Cancelled. Ubah dan batal mutasi manual (`inv_mov_update`, `inv_mov_cancel`), seperti pembatalan dokumen (`gr_cancel`, `do_cancel`, `sret_cancel`, `si_cancel`, `pi_cancel`), mengoreksi nilainya otomatis (true-up): satu jurnal per mutasi yang dibalik, bertanggal hari pembatalan (periodenya harus terbuka), Persediaan item lawan COGS; sisa nilai saat stok jadi 0 ikut disapu ke COGS. Mutasi masuk ke stok minus menyelesaikan stok minus itu pada harga masuknya (jurnal otomatis HPP lawan Persediaan, baris Revaluation "Penyelesaian Stok Minus" yang tidak bisa diubah atau dibatalkan per baris); mutasi keluar melewati 0 untuk item yang belum pernah punya harga ditolak `NEGATIVE_STOCK_NO_COST`.
5. **Transfer langsung berlaku**. `stf_create` tidak punya draft; kesalahan harus diperbaiki dengan `stf_cancel` lalu buat ulang. `stf_update` hanya mengubah metadata cetak (mobil, sopir, penerima, catatan).
6. **Opname langsung final, hanya baris yang diubah**. `opn_create` memposting penyesuaian dan jurnal saat itu juga. Gudang wajib. Ambil stok sistem per tanggal lewat `opn_system_stock` tepat sebelum posting, lalu kirim hanya baris yang diubah dengan `expectedSystemStock` = angka itu. Baris yang selisihnya melewati batas susut wajar (`opn_shrinkage`) wajib `reason` dari pengguna: tanyakan sebabnya, jangan mengarangnya. Gudang mana yang perlu dihitung: `opn_by_warehouse`. Bila stok berubah sejak diambil, `opn_create` ditolak `409 OPNAME_STOCK_CHANGED` dengan daftar barisnya: ambil ulang dan periksa lagi, jangan menebak. Stok aktual negatif ditolak.
7. **Opname bukan revaluasi**. `unitCost` pada baris opname ditolak (400); penurunan nilai persediaan akan menjadi dokumen tersendiri. Opname bertanggal mundur membandingkan stok per tanggal itu (STT sesudahnya tidak mengganggu), tetapi defisitnya diambil dari stok gudang saat ini.
8. **Pembatalan butuh stok di gudangnya**. `inv_mov_cancel`/`inv_mov_update` untuk mutasi masuk, `opn_cancel` untuk surplus, dan `gr_cancel` ditolak (`STOCK_INSUFFICIENT` / `GR_CANCEL_INSUFFICIENT_STOCK`) bila stok **di gudang mutasi itu** tidak cukup untuk dibalik; stok di gudang lain tidak dihitung. Baris item yang sama dalam satu dokumen dijumlah (juga di `stf_create`). Mutasi lama tanpa gudang dicek terhadap total item.
9. **Stok sedang diproses (`STOCK_BUSY`, 409)**. Transaksi stok atas item yang sama berjalan berurutan; bila menunggu lebih dari 5 detik, permintaan ditolak tanpa perubahan apa pun. Ulangi sebentar lagi, jangan ubah isinya.
10. **Hapus master**. `inv_item_delete` menghapus permanen item yang belum pernah punya mutasi stok, dan ditolak `ITEM_HAS_MOVEMENTS` bila item pernah punya mutasi (termasuk yang dibatalkan; riwayat stok tidak dihapus) atau ditolak bila dipakai invoice; nonaktifkan item itu (`inv_item_update isActive=false`). `wh_delete` ditolak untuk gudang bawaan/bersaldo/berriwayat; nonaktifkan saja (`wh_update isActive=false`).
11. **Stok dan nilai per tanggal**. `wh_stock_snapshot` dan `inv_item_stock_card` membaca nilai dari buku nilai persediaan per tanggal itu, bukan rata-rata hari ini: stok 30 Jun tetap bernilai seperti pada 30 Jun walau rata-ratanya naik sesudahnya. Nilai dicatat per item; nilai per gudang di snapshot adalah porsi kuantitasnya, jadi kartu stok per gudang tidak punya saldo nilai. Untuk tanggal sebelum nilai awal buku nilai item, nilainya `null` (`valueStatus` `VALUATION_BEFORE_BASELINE`, `valueAvailableFrom`): sampaikan bahwa nilainya tidak tersedia, jangan menghitung sendiri dari rata-rata; kuantitasnya tetap tepat.
12. **Batch**. `inv_item_batches` melacak pemakaian yang tertaut `sourceMovementId`; stok yang keluar tanpa tautan (SJ, Stok Keluar manual) dikurangkan dari batch tertua, sehingga total sisa batch tidak melebihi stok gudang. Produksi memakai aturan sisa yang sama.
13. **Data referensi terbuka**. GET items, gudang tidak butuh izin khusus (semua pengguna login boleh membaca) sehingga tool `read` untuk master tersedia bagi semua peran; hanya penulisan butuh `edit`. Pengecualian: kartu stok bernilai (`inv_item_stock_card`) adalah riwayat mutasi, jadi butuh izin lihat modul `inventory` seperti `inv_mov_list`.
14. **Stok minus** (hasil penjualan/produksi dengan bypass) dipantau di dasbor "Stok Minus Aktif"; saat barang masuk lagi, bagian yang menutup stok minus dinilai ulang pada harga masuknya.
15. **Draft opname untuk hitungan bertahap**. StaffProduksi boleh mengisi dan mengubah draft (modul `stock_opname_draft`), tetapi tidak mempostingnya: posting tetap di tangan yang berhak atas stok opname. Draft yang sama terbuka di layar Stok Opname, tab Draft: pengguna bisa melanjutkannya di sana dan sebaliknya. Ambil angka sistem lewat `opn_system_stock`, simpan baris yang sudah dihitung dengan `opn_draft_create`, lalu tambah atau perbaiki baris lewat `opn_draft_update` dengan `versi` terakhir. `OPNAME_DRAFT_EXISTS`: gudang itu sudah punya draft, lanjutkan yang ada (`opn_draft_list` dengan `warehouseId`), jangan membuangnya untuk membuat yang baru. `OPNAME_DRAFT_CHANGED`: orang lain mengubahnya, baca ulang lalu kirim hanya perubahan Anda. Baris `berubah` berarti stok sistem bergerak sesudah barang dihitung: laporkan nilai lama dan barunya, dan tanyakan apakah hitungan fisiknya masih benar atau perlu dihitung ulang; jangan mengganti `actualStock` sendiri. Lalu simpan jawabannya: `opn_draft_recheck` dengan `systemStock` yang baru bila hitungannya masih benar, `opn_draft_update` bila dihitung ulang. Bila hitungan selesai, baca semua halaman `opn_draft_get`: jumlah baris yang Anda terima harus sama dengan `jumlahBaris` pada satu `versi` yang sama, dan `jumlahBerubah` 0. Memastikan hitungan tidak mengganti `diubahOleh`: hitungan itu tetap atas nama yang menghitungnya. Bila ada baris yang `diubahOleh`-nya bukan pengguna Anda, atau `riwayat` memuat baris yang dihapus atau tanggal yang diganti orang lain, sebutkan nama orang, item, dan angkanya, lalu minta pengguna memastikannya sebelum diposting: opname itu tercatat atas nama pengguna. Sesudah itu posting dengan `opn_draft_post` dan `versi` itu; jangan mengirim ulang barisnya lewat `opn_create`, karena draftnya lalu tetap terbuka dengan hitungan yang sudah tercatat, dan menghalangi draft baru di gudang itu. `OPNAME_DRAFT_RECHECK_REQUIRED`: belum ada yang diposting dan draft tetap terbuka; tanyakan baris di `items` seperti di atas, lalu posting versi yang baru. `OPNAME_DRAFT_CHANGED` saat memposting: draft berubah sesudah dibaca; sampaikan isi `perubahan` ke pengguna dulu. Bila postingnya menunggu persetujuan (juga dari antrian tipe `StockOpname`), jangan mengubah draft itu: versi yang diajukan tidak akan bisa disetujui lagi, dan yang baru harus diajukan dengan `menggantikan` berisi `approvalId` yang lama. `opn_draft_discard` hanya untuk draft yang memang tidak dipakai; bila keliru, buka lagi dengan `bukaLagi: true`. Baris yang terlanjur dihapus atau tertimpa dikembalikan dengan `kembalikanVersi` (versinya ada di `riwayat`); perubahan yang dibuat sesudah versi itu ikut mundur.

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
| Selisih opname | `difference` = stok aktual - stok sistem per tanggal opname; HPP, Kehilangan Persediaan, atau Selisih Persediaan |
| Batas susut wajar | `limitQty` di `opn_shrinkage`: rata-rata susut produksi 12 bulan |
| Barang titipan, titipan Customer | `consignmentOwnerId` pada barang, `ownerPartyId` pada opname |
| HPP / harga pokok rata-rata / HPP rata-rata | `averageCost` (Weighted Average Cost, satu angka per item) |
| Nilai persediaan | stok x `averageCost` |
| Stok minimum / stok rendah | `minimumStock`; status stok `low` / `out` / `ok` |
| Batch / lot | mutasi masuk aktif + sisa tersedia (`inv_item_batches`) |
| Akun persediaan umum | 1.4.0 |
| Draft opname / hitungan belum selesai | `StockOpnameDraft` (nomor `DSO-...`) |
| Tahun fiskal terbuka | `FiscalYear.isClosed=false` yang mencakup tanggal transaksi |
| Izin stok minus | capability `inventory.negative_stock` |
