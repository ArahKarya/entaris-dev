# Katalog Tool AIRA/MCP Entaris

> File ini dibangkitkan dari `docs/ai-tools/_guides/_README.md` oleh `npm run ai-tools:docs` — ubah sumbernya, bukan hasilnya.

Katalog ini mendokumentasikan **semua fungsi Entaris** yang dapat dipanggil agen (AIRA) sebagai *tool*. Saat ini: **555** tool dalam **14** toolset (read 256, write 174, critical 125); 706 route API terinventaris. Seluruh tool **aktif** secara bawaan dan disajikan lewat satu endpoint MCP `/mcp` (lihat ARSITEKTUR-MCP.md); level AIRA pengguna dan kelas tool-nya menentukan apakah panggilan langsung dieksekusi atau menunggu persetujuan manusia, dan owner dapat menonaktifkan/menetapkan tier per tool.

Arsitektur MCP (identitas per-user, tier, antrian persetujuan, spesifikasi token + actor assertion): [ARSITEKTUR-MCP.md](ARSITEKTUR-MCP.md). Panduan klien MCP + implementasi referensi penanda tangan: [PANDUAN-KLIEN-MCP.md](PANDUAN-KLIEN-MCP.md). Panel chat (sesi disimpan Entaris, kontrak ke engine, blok identitas): [PANEL-CHAT.md](PANEL-CHAT.md).

## Cara membaca

| File | Isi |
|---|---|
| [INDEX.md](INDEX.md) | Semua toolset + tabel seluruh tool (cari dengan Ctrl+F) |
| `<toolset>.md` | Tujuan, **ALUR BISNIS**, lalu rincian tiap tool (parameter, contoh, efek pembukuan) |
| [PROSEDUR.md](PROSEDUR.md) | Sepuluh pekerjaan dari awal sampai akhir: tool berurutan, asal tiap ID, siapa menyetujui, cara lanjut, cara membatalkan |
| [DENYLIST.md](DENYLIST.md) | Endpoint yang sengaja TIDAK menjadi tool + alasannya |
| [GLOSARIUM.md](GLOSARIUM.md) | Istilah bisnis & teknis (STT, SJ, HPP, COA, JV, ...) |
| [AUDIT.md](AUDIT.md) | Hasil rekonsiliasi registry Juni 2026 vs kode (temuan & perbaikan) |
| `catalog.json` | Versi mesin-baca (dokumentasi per tool ikut disertakan) — kelak disajikan sebagai resource MCP |

Toolset: penjualan, pembelian, persediaan, produksi, akuntansi, kas-bank, aset-umum, pengajuan-pembayaran, persetujuan, laporan, dashboard, master-data, sistem, obrolan.

## Risk

| Risk | Di level Standar | Arti |
|---|---|---|
| `read` | Langsung | Hanya membaca. Termasuk POST murni baca (`safeNonGet`: preview/ekspor data). |
| `write` | Langsung untuk draft dan langkah ringan, selain itu menunggu persetujuan | Membuat/mengubah draft atau keadaan yang dapat dibalik; tidak memposting buku besar/stok. |
| `critical` | Menunggu persetujuan | Memposting Buku Besar/stok/HPP rata-rata, membatalkan/membalik dokumen terposting, pembayaran, keputusan persetujuan. |

Di level **Langsung** semuanya dijalankan pada panggilan itu juga, sebatas hak peran. Beberapa rute tetap meminta persetujuan dokumennya sendiri; tool-nya menyebut itu di baris "Persetujuan dokumen". Cara mengulang, mengosongkan kolom, dan pilihan pengaman: "Menulis lewat agen" di [sistem.md](sistem.md).

Field penting per tool: `draftCapable` (hanya membuat draft / pengajuan pending), `postingEffect` (efek jurnal/stok/HPP rata-rata), `confirm_template` (kalimat persetujuan), `roles` + `module`/`permAction` (izin RBAC nyata), `params` (path/query/body dengan tipe, wajib, enum).

## Konvensi

- Nama tool: `snake_case`, `<modul>_<aksi>` (mis. `so_submit`, `payreq_pay`). Nama lama dipertahankan bila benar.
- `handler` = `METHOD /api/path` persis seperti route Express (nama `:param` ikut menjadi nama argumen).
- Kode berbahasa Inggris, dokumentasi Bahasa Indonesia.
- `group` (legacy, dipakai whitelist modul AIRA di UI) tetap ada; `toolset` adalah pengelompokan katalog baru.

## Sumber kebenaran & alur kerja

- **Registry**: `server/src/ai/aira-tool-router.json` (satu-satunya; salinan lama di `docs/erd-ai-layer/config/` dihapus). Tipe: `server/src/ai/types.ts`; validasi: `server/src/ai/registry.ts`.
- **Persediaan route**: dihitung statis dari kode (`server/src/ai/catalog/inventoryRoutes.ts`) — `npm run ai-tools:inventory` (JSON di `server/scripts/ai-tools/out/`).
- **Denylist**: `server/src/ai/catalog/denylist.ts`.
- **Panduan alur bisnis**: tulisan tangan di `docs/ai-tools/_guides/<toolset>.md` (paragraf pertama = tujuan; bagian `###` = ALUR BISNIS). Tabel jenis persetujuan, pemegang hak, dan pilihan pengaman ditulis sebagai penanda berkurung kurawal ganda dan diisi dari kode (`server/src/ai/catalog/generatedFacts.ts`); angka tool di ARSITEKTUR-MCP.md dan PANDUAN-KLIEN-MCP.md juga.
- **Prosedur per pekerjaan**: `docs/ai-tools/_guides/prosedur/<nn>-<id>.md`, dengan `_umum.md` yang ditambahkan ke tiap prosedur. Tes `aiToolsProcedures` menolak tool, argumen, atau kolom yang tidak ada.
- **Dokumentasi**: `npm run ai-tools:docs` (server/) membangkitkan ulang seluruh `docs/ai-tools/` secara idempoten.

### Menambah endpoint baru

1. Buat route seperti biasa.
2. Tambahkan entri tool di registry (atau masukkan ke denylist dengan alasan).
3. `npm run ai-tools:docs`, commit hasilnya.
4. `npm run ai-tools:check` harus hijau.

### Drift guard (`npm run ai-tools:check` + test vitest `aiToolsCatalog` dan `aiToolsGuides`)

Gagal bila: (a) handler registry tak cocok route nyata; (b) route non-denylist tanpa tool; (c) tool write/critical tanpa `confirm_template`/`postingEffect`; (d) tool tanpa deskripsi/parameter terdokumentasi; (e) `docs/ai-tools` tidak mutakhir terhadap registry; (f) parameter tool berbeda dari yang dibaca rutenya (skema Zod, `req.query`, `req.body`) tanpa alasan di `server/src/ai/paramDifferences.ts`; (g) panduan atau teks tool menyebut pemegang hak, jenis persetujuan, jumlah tool, atau nama tool yang berbeda dari kode. CI menjalankannya setelah test server.
