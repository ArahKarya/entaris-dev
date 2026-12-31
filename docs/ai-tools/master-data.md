# Toolset: Master Data (`master-data`)

> Dibangkitkan otomatis dari `server/src/ai/aira-tool-router.json` — jangan ubah manual. Panduan alur: `docs/ai-tools/_guides/`.

12 tool (read 6, write 5, critical 1)

## Tujuan

Toolset **master-data** mengelola data induk mitra bisnis: **Customer & Supplier** (entitas `Party`). Mitra dipakai di hampir semua dokumen: penawaran, SO, DO, Invoice Penjualan (Customer), PO, STT, Invoice Pembelian (Supplier), pembayaran, uang muka. Satu mitra bisa berperan ganda (`partyType = Both`). Akun COA, gudang, dan item stok adalah master lain yang berada di toolset akuntansi dan persediaan; toolset ini khusus mitra. Daftar dan pencarian bisa dipakai siapa saja yang login; membuat/mengubah mitra butuh izin modul `parties` ubah; menghapus butuh capability `doc.cancel`.

## ALUR BISNIS

### Alur penggunaan

1. **Cari dulu, jangan buat duplikat.** Gunakan `party_search` (filter `search`, `type`, `isActive`, `hasOutstanding`) atau `party_similar` (deteksi nama mirip, skor Levenshtein >= 0.6, maks. 5 hasil).
2. **Buat** dengan `party_create` (hanya `name` dan `partyType` wajib). Mitra langsung aktif dengan saldo 0; tidak ada status draft dan tidak ada jurnal.
3. **Ubah** dengan `party_update` (parsial). `isActive=false` menyembunyikan mitra dari pilihan transaksi baru tanpa menghapus riwayat.
4. **Hapus** dengan `party_delete`: bila mitra sudah punya Invoice Penjualan, Invoice Pembelian, atau pembayaran, sistem TIDAK menghapus melainkan menonaktifkan (respons `deactivated: true`); hanya mitra tanpa transaksi yang benar-benar dihapus (`deleted: true`).
5. **Pantau** dengan `party_summary` (KPI daftar yang difilter), `party_dashboard` (ringkasan: total dan daftar teratas dari semua mitra bersaldo, termasuk nonaktif dan demo; jumlah mitra hanya yang aktif), dan `party_get` (satu mitra lengkap dengan saldo).

### Peta tool

| Tool | Fungsi | Risiko |
|---|---|---|
| `party_search` | Daftar/cari mitra (mode daftar atau picker) | read |
| `party_get` | Detail satu mitra + saldo tersimpan | read |
| `party_summary` | KPI agregat dengan filter yang sama seperti daftar | read |
| `party_dashboard` | Total piutang, hutang, uang muka, mitra teratas | read |
| `party_similar` | Cek duplikat berdasar nama | read |
| `party_create` | Mitra baru | write |
| `party_update` | Ubah data/status mitra | write |
| `party_delete` | Hapus atau nonaktifkan | critical (cap `doc.cancel`) |

Item jasa untuk baris Invoice Penjualan juga ada di toolset ini: `svc_create`, `svc_update`, dan `svc_delete` (hanya menonaktifkan; butuh `doc.cancel`), dengan izin ubah modul `sales_invoice`. Akun pendapatan di item jasa dipakai semua Invoice berikutnya yang memuatnya.

### Aturan data

- **Jenis mitra** (`partyType`): `Customer`, `Supplier`, `Both`. Filter `type=Customer` atau `Supplier` ikut menyertakan mitra bertipe `Both`; `type=Both` hanya yang bertipe `Both`.
- **Saldo tersimpan** (cache di record mitra, diperbarui saat transaksi diposting, bukan dihitung ulang tiap query):
  - `outstandingAmount`: sisa piutang (Customer) atau sisa hutang (Supplier) dari Invoice belum lunas.
  - `depositBalance`: saldo uang muka yang kita bayarkan ke Supplier (Uang Muka Pembelian, akun 1.3).
  - `customerDepositBalance`: saldo uang muka yang diterima dari Customer.
  - `openingOutstanding`: saldo awal hasil impor/setup.
  Jika saldo tampak tidak cocok dengan buku besar, jalankan `hc_run` (toolset sistem) untuk diagnostik integritas.
- **`isWapu`**: menandai mitra sebagai Wajib Pungut (WAPU). Memengaruhi perlakuan pajak pada Invoice BARU yang melibatkan mitra tersebut; perubahan tidak mengubah Invoice lama.
- **`taxId`** menyimpan NPWP. Pencarian `search` mencocokkan nama, email, telepon, dan NPWP (tidak peka huruf besar).
- **Mode daftar vs picker**: `party_search` masuk mode daftar bila ada salah satu `search`, `sort`, `isActive`, atau `hasOutstanding` (paging bawaan 25, maks. 500; `sort` field `name`, `outstanding`, `deposit`). Selain itu mode picker (bawaan 100, maks. 200, urut nama). Keduanya mengembalikan `{ data, total, page, limit }`.
- Mitra dummy (`isDummy`) dikecualikan dari `party_dashboard`.
- Audit: semua perubahan lewat `PUT/POST/DELETE /api/parties` tercatat di Jejak Audit (lihat toolset sistem, `audit_list`).

### Hak akses

- GET (daftar, detail, summary, dasbor, similar): terbuka untuk semua pengguna login karena dipakai untuk mengisi form di seluruh aplikasi (guard `requireWrite('parties')`).
- POST/PUT: izin modul `parties` ubah (bawaan Admin, Accountant, StaffProduksi).
- DELETE: tambahan capability `doc.cancel` (bawaan Admin dan Accountant).

### Jebakan umum

- Membuat mitra dengan nama yang hampir sama (mis. "PT Maju" vs "PT. Maju") menimbulkan dua saldo terpisah. Selalu panggil `party_similar` sebelum `party_create`.
- `party_update` mengirim hanya field yang diubah. Mengosongkan kolom hanya lewat `kosongkan` (mis. `["email"]`); `email: ""` dianggap tidak dikirim. `isActive=false` bukan penghapusan.
- `party_delete` pada mitra bertransaksi hanya menonaktifkan; jangan menyimpulkan data hilang. Mitra yang dinonaktifkan masih tampil dengan filter `isActive=false`.
- `outstandingAmount` hanya satu kolom per mitra. `party_dashboard` menghitung mitra bertipe `Both` pada kedua sisi (total piutang dan total hutang), sehingga angkanya bisa terhitung ganda. Untuk rincian per sisi gunakan laporan umur (`rpt_aging`, `type` Customer atau Supplier).
- Format email harus valid (kosong diperbolehkan); selain itu respons 400 dengan pesan validasi.

### Peta istilah

| Istilah Indonesia | Istilah kode/sistem |
|---|---|
| Customer | Customer (`partyType`) |
| Supplier / Supplier | Supplier |
| Customer & Supplier | Both |
| Mitra / Pihak | Party |
| Saldo piutang/hutang | `outstandingAmount` |
| Uang muka Supplier | `depositBalance` (Supplier Uang muka) |
| Uang muka Customer | `customerDepositBalance` (Customer Uang muka) |
| WAPU | Wajib Pungut (`isWapu`) |
| NPWP | `taxId` |

## Daftar tool

| Tool | Risk | Draft | Handler |
|---|---|---|---|
| [`party_create`](#party_create) | write | tidak | `POST /api/parties` |
| [`party_dashboard`](#party_dashboard) | read | - | `GET /api/parties/dashboard` |
| [`party_delete`](#party_delete) | critical | tidak | `DELETE /api/parties/:id` |
| [`party_get`](#party_get) | read | - | `GET /api/parties/:id` |
| [`party_search`](#party_search) | read | - | `GET /api/parties` |
| [`party_similar`](#party_similar) | read | - | `GET /api/parties/similar` |
| [`party_summary`](#party_summary) | read | - | `GET /api/parties/summary` |
| [`party_update`](#party_update) | write | tidak | `PUT /api/parties/:id` |
| [`svc_create`](#svc_create) | write | tidak | `POST /api/service-items` |
| [`svc_delete`](#svc_delete) | write | tidak | `DELETE /api/service-items/:id` |
| [`svc_list`](#svc_list) | read | - | `GET /api/service-items` |
| [`svc_update`](#svc_update) | write | tidak | `PATCH /api/service-items/:id` |

## Rincian tool

### party_create

**Ringkasan:** Buat Customer/Supplier baru (name dan partyType wajib). Langsung aktif; tidak ada draft. Cek duplikat dulu dengan party_similar.

- **Risk:** `write`, tanpa menunggu persetujuan di level Standar dan Langsung
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `parties` / `edit`)
- **Handler:** `POST /api/parties` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | body | `string` | ya | Nama mitra |
| `partyType` | body | enum: `Customer`, `Supplier`, `Both` | ya | Customer, Supplier, Both = keduanya |
| `phone` | body | `string` | tidak |  |
| `email` | body | `email` | tidak |  |
| `address` | body | `string` | tidak |  |
| `taxId` | body | `string` | tidak |  |
| `isWapu` | body | `boolean` | tidak | Tandai Wajib Pungut (WAPU) PPN/pajak |

**Contoh pemanggilan**

```json
{
  "tool": "party_create",
  "args": {
    "name": "<name>",
    "partyType": "Customer"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Record mitra baru (201).>"
}
```

**Isi hasil:** Record mitra baru (201).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Hanya membuat master mitra aktif (saldo awal 0).

**Teks konfirmasi:** Daftarkan mitra baru[ sebagai {partyType}]

**Prasyarat**

- Sudah cek party_similar agar tidak duplikat

**Tool terkait:** [`party_similar`](#party_similar), [`party_update`](#party_update)

### party_dashboard

**Ringkasan:** Dasbor mitra. Total dan daftar teratas mencakup SEMUA mitra yang bersaldo, termasuk yang nonaktif dan mitra demo; hanya jumlah mitra (totalCustomers, totalSuppliers) yang menghitung mitra aktif saja. Isi: total piutang (sisi piutang Customer dan Customer & Supplier, kolom receivableOutstanding), total hutang (sisi hutang Supplier dan Customer & Supplier, kolom payableOutstanding), total uang muka, dan daftar teratas per sisi. Mitra Customer & Supplier dihitung sekali per sisi (hutang 30 jt dan piutang 20 jt menambah totalHutang 30 jt dan totalPiutang 20 jt). Tanpa parameter.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `parties` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul parties: jawabannya memuat kontak, NPWP, atau sisa tagihan pihak.
- **Handler:** `GET /api/parties/dashboard` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter:** tidak ada.

**Contoh pemanggilan**

```json
{
  "tool": "party_dashboard",
  "args": {}
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Ringkasan {summary: {totalCustomers, totalSuppliers (mitra aktif), totalPiutang, totalHuta>"
}
```

**Isi hasil:** Ringkasan {summary: {totalCustomers, totalSuppliers (mitra aktif), totalPiutang, totalHutang, totalCustomerDeposit, totalVendorDeposit}, topCustomers (sisi piutang), topVendors (sisi hutang), agingPiutang/agingHutang {current, d30, d60, d90, over90, adjustments, difference, total (= GL)} per hari ini dari rekonstruksi rpt_aging, agingPiutangInvoices/agingHutangInvoices (10 Invoice paling lama lewat hari mulai umur), pembayaran terakhir}.

### party_delete

**Ringkasan:** Hapus mitra. Bila sudah punya Invoice Penjualan/pembelian/pembayaran, mitra TIDAK dihapus melainkan dinonaktifkan; hanya mitra tanpa transaksi yang benar-benar dihapus. Butuh capability doc.cancel.

- **Risk:** `critical`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `parties` / `edit`, capability `doc.cancel`)
- **Handler:** `DELETE /api/parties/:id` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID mitra (UUID) |

**Contoh pemanggilan**

```json
{
  "tool": "party_delete",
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
  "confirm": "Hapus <id>. Bila sudah punya transaksi, hanya dinonaktifkan"
}
```

**Isi hasil:** {message, deleted:true} atau {message, deactivated:true}.

**Efek pembukuan/stok:** Tidak ada jurnal. Menghapus master permanen (tanpa transaksi) atau menonaktifkan (ada transaksi).

**Teks konfirmasi:** Hapus {id}. Bila sudah punya transaksi, hanya dinonaktifkan

**Error umum**

- 404: data mitra tidak ditemukan

### party_get

**Ringkasan:** Detail satu Customer/Supplier termasuk saldo terutang tersimpan (outstandingAmount) dan saldo uang muka Supplier/Customer.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `parties` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul parties: jawabannya memuat kontak, NPWP, atau sisa tagihan pihak.
- **Handler:** `GET /api/parties/:id` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID mitra (UUID) |

**Contoh pemanggilan**

```json
{
  "tool": "party_get",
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
  "data": "<Satu record mitra lengkap.>"
}
```

**Isi hasil:** Satu record mitra lengkap.

**Error umum**

- 404: pihak tidak ditemukan

**Tool terkait:** [`party_search`](#party_search)

### party_search

**Ringkasan:** Daftar/cari Customer & Supplier. Mode daftar (aktif bila ada search/sort/isActive/hasOutstanding): filter + sort + paging maks. 500; mode picker (type/page/limit saja): maks. 200 urut nama. type=Customer/Supplier ikut menyertakan pihak bertipe Both.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `parties` / `view`)
- **Catatan akses:** GET master referensi terbuka untuk semua pengguna login (requireWrite: hanya tulis butuh izin parties edit). Lewat AIRA butuh izin lihat modul parties: jawabannya memuat kontak, NPWP, atau sisa tagihan pihak.
- **Handler:** `GET /api/parties` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `type` | query | enum: `Customer`, `Supplier`, `Both` | tidak | Jenis mitra |
| `page` | query | `number` | tidak | Halaman (mulai 1) |
| `limit` | query | `number` | tidak | Ukuran halaman (bawaan 25 mode daftar / 100 mode picker) |
| `search` | query | `string` | tidak | Cari di nama, email, telepon, NPWP |
| `isActive` | query | enum: `true`, `false` | tidak | Filter status aktif |
| `hasOutstanding` | query | enum: `true`, `false` | tidak | true = hanya yang punya saldo terutang >0; false = tanpa |
| `sort` | query | `string` | tidak | Urutan, mis. name:asc \| outstanding:desc \| deposit:desc (field: name, outstanding, deposit) |

**Contoh pemanggilan**

```json
{
  "tool": "party_search",
  "args": {
    "type": "Customer",
    "page": 1
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data[] mitra {id, name, partyType, phone, email, address, taxId, isActive, isWapu, outsta>"
}
```

**Isi hasil:** {data[] mitra {id, name, partyType, phone, email, address, taxId, isActive, isWapu, outstandingAmount, depositBalance, customerDepositBalance}, total, page, limit}.

**Error umum**

- 400: jenis mitra/filter tidak valid

**Tool terkait:** [`party_get`](#party_get), [`party_similar`](#party_similar), [`party_summary`](#party_summary)

### party_similar

**Ringkasan:** Deteksi duplikat: cari maks. 5 mitra bernama mirip (substring + Levenshtein, skor >=0.6). Panggil sebelum party_create. name minimal 2 karakter.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `parties` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul parties: jawabannya memuat kontak, NPWP, atau sisa tagihan pihak.
- **Handler:** `GET /api/parties/similar` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `name` | query | `string` | ya | Nama yang dicek (min. 2 karakter) |
| `type` | query | enum: `Customer`, `Supplier`, `Both` | tidak | Batasi jenis mitra |

**Contoh pemanggilan**

```json
{
  "tool": "party_similar",
  "args": {
    "name": "<name>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{data[] {id, name, partyType, phone, isActive, similarity 0..1}}.>"
}
```

**Isi hasil:** {data[] {id, name, partyType, phone, isActive, similarity 0..1}}.

**Tool terkait:** [`party_create`](#party_create)

### party_summary

**Ringkasan:** KPI ringkas daftar mitra dengan filter yang sama seperti party_search mode daftar (type, search, isActive, hasOutstanding): jumlah mitra, total piutang/hutang, total uang muka.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `parties` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login. Lewat AIRA butuh izin lihat modul parties: jawabannya memuat kontak, NPWP, atau sisa tagihan pihak.
- **Handler:** `GET /api/parties/summary` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `type` | query | enum: `Customer`, `Supplier`, `Both` | tidak | Jenis mitra |
| `search` | query | `string` | tidak | Cari nama/email/telepon/NPWP |
| `isActive` | query | enum: `true`, `false` | tidak | Filter status aktif |
| `hasOutstanding` | query | enum: `true`, `false` | tidak | Filter punya saldo terutang |

**Contoh pemanggilan**

```json
{
  "tool": "party_summary",
  "args": {
    "type": "Customer",
    "search": "<search>"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<Agregat KPI mitra (jumlah per tipe, totalReceivable dari sisi piutang, totalPayable dari s>"
}
```

**Isi hasil:** Agregat KPI mitra (jumlah per tipe, totalReceivable dari sisi piutang, totalPayable dari sisi hutang, total uang muka, jumlah mitra bersaldo).

**Error umum**

- 400: filter tidak valid

### party_update

**Ringkasan:** Ubah data mitra (nama, tipe, kontak, NPWP, isWapu, isActive). Parsial: hanya field yang dikirim berubah; phone/email/address/taxId dihapus dengan argumen kosongkan. Perhatian: isWapu/taxId memengaruhi perlakuan pajak Invoice berikutnya; isActive=false menyembunyikan dari pilihan transaksi baru. Ganti partyType yang melepas sisi piutang atau hutang ditolak selama sisi itu masih dipakai (menambah sisi, mis. Customer ke Customer & Supplier, selalu boleh).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant, StaffProduksi (modul `parties` / `edit`)
- **Handler:** `PUT /api/parties/:id` (src/routes/parties.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID mitra (UUID) |
| `name` | body | `string` | tidak | Nama. |
| `partyType` | body | enum: `Customer`, `Supplier`, `Both` | tidak |  |
| `phone` | body | `string` | tidak |  |
| `email` | body | `email` | tidak |  |
| `address` | body | `string` | tidak |  |
| `taxId` | body | `string` | tidak |  |
| `isWapu` | body | `boolean` | tidak |  |
| `isActive` | body | `boolean` | tidak | Status aktif. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["phone"]`): `phone`, `email`, `address`, `taxId`

**Contoh pemanggilan**

```json
{
  "tool": "party_update",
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
  "confirm": "Ubah data <id>"
}
```

**Isi hasil:** Record mitra terbaru.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok langsung; memengaruhi Invoice BARU (pajak WAPU, status aktif). Invoice lama tidak diubah. Ganti tipe yang menambah sisi menghitung ulang saldo piutang/hutang pihak (receivableOutstanding, payableOutstanding) dari dokumen sisi itu.

**Teks konfirmasi:** Ubah data {id}

**Error umum**

- 404: data pihak tidak ditemukan
- 400 PARTY_TYPE_HAS_BALANCE: ganti tipe melepas sisi (piutang atau hutang) yang masih punya saldo, saldo awal, uang muka, invoice yang belum dibatalkan, atau baris Buku Besar; atau memindahkan saldo awal yang belum diarahkan

**Tool terkait:** [`party_get`](#party_get)

### svc_create

**Ringkasan:** Membuat master item jasa baru (kode unik, nama, satuan, tarif bawaan, akun pendapatan). Dipakai pada baris invoice jenis jasa.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`)
- **Handler:** `POST /api/service-items` (src/routes/serviceItems.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `code` | body | `string` | ya | Kode. |
| `name` | body | `string` | ya | Nama. |
| `unit` | body | `string` | tidak | Satuan. |
| `defaultRate` | body | `number` | tidak | Tarif bawaan per satuan. |
| `accountId` | body | `uuid` | ya | Akun pendapatan (COA) tempat invoice jasa ini dikreditkan. |
| `description` | body | `string` | tidak | Keterangan. |
| `vatStatus` | body | enum: `TAXABLE`, `EXEMPT`, `NOT_TAXABLE` | tidak | Status PPN: TAXABLE = kena PPN, EXEMPT = dibebaskan, NOT_TAXABLE = tidak kena. Menentukan tarif bila baris dokumen tidak menyebutnya. Tanyakan ke pengguna, jangan ditebak. |

**Contoh pemanggilan**

```json
{
  "tool": "svc_create",
  "args": {
    "code": "<code>",
    "name": "<name>",
    "accountId": "00000000-0000-0000-0000-000000000000"
  }
}
```

**Contoh hasil di level Standar (dipersingkat)**

```json
{
  "ok": true,
  "status": "pending_approval",
  "approvalId": "<id>",
  "confirm": "Buat jasa baru <code>"
}
```

**Isi hasil:** ServiceItem yang dibuat (dengan account).

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Hanya master data.

**Teks konfirmasi:** Buat jasa baru[ {code}]

**Error umum**

- 409/400: kode sudah dipakai.
- 400: ACCOUNT_GROUP / ACCOUNT_ROOT_TYPE / ACCOUNT_INACTIVE / ACCOUNT_CONTROL: akun pendapatan harus akun REVENUE detail aktif, bukan akun kontrol atau pajak (aturan sales_line, sama dengan baris Invoice; daftar akun yang diterima: GET /api/coa/flat?rule=sales_line)

### svc_delete

**Ringkasan:** Menonaktifkan item jasa (soft delete: isActive=false; data tidak dihapus dan dapat diaktifkan lagi lewat svc_update). Butuh capability doc.cancel.

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`, capability `doc.cancel`)
- **Handler:** `DELETE /api/service-items/:id` (src/routes/serviceItems.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID item jasa. |

**Contoh pemanggilan**

```json
{
  "tool": "svc_delete",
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
  "confirm": "Nonaktifkan jasa <id>"
}
```

**Isi hasil:** { success: true }.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Item jasa dinonaktifkan; dokumen lama tidak terpengaruh.

**Teks konfirmasi:** Nonaktifkan jasa {id}

**Tool terkait:** [`svc_update`](#svc_update)

### svc_list

**Ringkasan:** Daftar item jasa (master layanan untuk invoice: kode, nama, satuan, tarif bawaan, akun pendapatan). Tanpa page: semua baris; dengan page: paging.

- **Risk:** `read`, dijalankan langsung
- **Roles & izin:** Admin, Accountant, Viewer (modul `sales_invoice` / `view`)
- **Catatan akses:** GET terbuka untuk semua pengguna login (data referensi); hanya tulis butuh izin ubah modul sales_invoice. Lewat AIRA butuh izin lihat modul sales_invoice: jawabannya memuat harga jasa.
- **Handler:** `GET /api/service-items` (src/routes/serviceItems.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `search` | query | `string` | tidak | Cari kode/nama. |
| `isActive` | query | enum: `true`, `false` | tidak | Filter aktif/nonaktif. |
| `page` | query | `number` | tidak | Aktifkan paging bila diisi. |
| `limit` | query | `number` | tidak | Baris per halaman (maks 200). |
| `sort` | query | `string` | tidak | code \| name \| defaultRate; awalan '-' = menurun (mode paging). |

**Contoh pemanggilan**

```json
{
  "tool": "svc_list",
  "args": {
    "search": "<search>",
    "isActive": "true"
  }
}
```

**Contoh hasil (dipersingkat)**

```json
{
  "ok": true,
  "status": 200,
  "data": "<{ data: ServiceItem[] (dengan account), total?, page?, limit? }.>"
}
```

**Isi hasil:** { data: ServiceItem[] (dengan account), total?, page?, limit? }.

### svc_update

**Ringkasan:** Mengubah sebagian field master item jasa (kode, nama, satuan, tarif bawaan, akun, deskripsi, status aktif).

- **Risk:** `write`, di level Standar menunggu persetujuan, di level Langsung tidak
- **Draft-capable:** tidak (efek langsung)
- **Roles & izin:** Admin, Accountant (modul `sales_invoice` / `edit`)
- **Handler:** `PATCH /api/service-items/:id` (src/routes/serviceItems.ts)
- **Status bawaan:** aktif (dapat dinonaktifkan per tool di Pengaturan → AIRA)

**Parameter**

| Nama | Lokasi | Tipe | Wajib | Keterangan |
|---|---|---|---|---|
| `id` | path | `string` | ya | ID item jasa. |
| `code` | body | `string` | tidak | Kode. |
| `name` | body | `string` | tidak | Nama. |
| `unit` | body | `string` | tidak | Satuan. |
| `defaultRate` | body | `number` | tidak |  |
| `accountId` | body | `uuid` | tidak | ID akun COA. |
| `description` | body | `string` | tidak | Keterangan. |
| `isActive` | body | `boolean` | tidak | false = nonaktif; true = aktifkan kembali. |
| `vatStatus` | body | enum: `TAXABLE`, `EXEMPT`, `NOT_TAXABLE` | tidak | Status PPN: TAXABLE = kena PPN, EXEMPT = dibebaskan, NOT_TAXABLE = tidak kena. Menentukan tarif bila baris dokumen tidak menyebutnya. Tanyakan ke pengguna, jangan ditebak. Tidak dikirim = tetap; null = belum diisi. |

**Bisa dikosongkan** (argumen `kosongkan`, mis. `["description"]`): `description`, `vatStatus`

**Contoh pemanggilan**

```json
{
  "tool": "svc_update",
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
  "confirm": "Ubah jasa <id>"
}
```

**Isi hasil:** ServiceItem setelah diubah.

**Efek pembukuan/stok:** Tidak ada efek jurnal/stok. Invoice lama tidak berubah; perubahan akun hanya berlaku untuk invoice berikutnya.

**Teks konfirmasi:** Ubah jasa {id}

**Error umum**

- 400: ACCOUNT_GROUP / ACCOUNT_ROOT_TYPE / ACCOUNT_INACTIVE / ACCOUNT_CONTROL: akun pendapatan harus akun REVENUE detail aktif, bukan akun kontrol atau pajak (aturan sales_line, sama dengan baris Invoice; daftar akun yang diterima: GET /api/coa/flat?rule=sales_line)

