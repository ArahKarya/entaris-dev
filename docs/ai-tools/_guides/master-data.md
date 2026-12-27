Toolset **master-data** mengelola data induk mitra bisnis: **Customer & Supplier** (entitas `Party`). Mitra dipakai di hampir semua dokumen: penawaran, SO, DO, Invoice Penjualan (Customer), PO, STT, Invoice Pembelian (Supplier), pembayaran, uang muka. Satu mitra bisa berperan ganda (`partyType = Both`). Akun COA, gudang, dan item stok adalah master lain yang berada di toolset akuntansi dan persediaan; toolset ini khusus mitra. Daftar dan pencarian bisa dipakai siapa saja yang login; membuat/mengubah mitra butuh izin modul `parties` ubah; menghapus butuh capability `doc.cancel`.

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
