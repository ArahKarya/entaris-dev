# Arsitektur MCP: Entaris sebagai MCP Server untuk engine AIRA

Status: **Tahap 1-4 diimplementasikan** (endpoint `/mcp`, identitas per-user, tier & antrian persetujuan, token & riwayat di Settings; panel chat memakai engine AIRA lewat API kompatibel-OpenAI, lihat [PANEL-CHAT.md](PANEL-CHAT.md)). Katalog tool: [README.md](README.md) · [INDEX.md](INDEX.md). Panduan klien MCP (koneksi, assertion, implementasi referensi): [PANDUAN-KLIEN-MCP.md](PANDUAN-KLIEN-MCP.md).

## Ringkasan

- **Satu endpoint** `POST /mcp` (Streamable HTTP, **stateless**, respons JSON). Tidak ada endpoint per-toolset.
- Menyajikan **semua tool registry yang tidak masuk denylist** (462, semuanya `enabled:true` secara default; owner dapat menonaktifkan/menetapkan tier per tool lewat `PATCH /api/ai/config/tools/:name`) ditambah meta-tool `cari_tool`, `dokumen_tool`, `whoami`, `pratinjau_tool` (+ `panggil_tool` pada mode ringkas).
- **Entaris, bukan engine AIRA, memutuskan siapa boleh apa**: tiap panggilan dijalankan lewat handler Express asli dengan JWT berumur pendek atas nama **user Entaris** yang sedang dilayani. RBAC, validasi Zod, `needsApproval`, jejak audit berlaku seperti di UI.
- Hanya dijangkau lewat jaringan privat; jangan dipublikasikan ke internet.

## Identitas: token + actor assertion

Dua lapis autentikasi per request:

1. **Token servis per profil engine AIRA**: `Authorization: Bearer entmcp_...` (dibuat di *Settings > AIRA (MCP)*). Hanya `sha256(token)` yang disimpan. Token punya `signing secret` (`entsig_...`) yang dipakai menandatangani assertion.
2. **Actor assertion per panggilan** yang menyatakan *siapa* yang sedang dilayani.

### Spesifikasi actor assertion (v1)

| Header | Isi |
|---|---|
| `X-Entaris-Actor` | `base64url(JSON)` tanpa padding |
| `X-Entaris-Actor-Sig` | hex `HMAC-SHA256(signingSecret, <string base64url persis seperti di header>)` |

Payload JSON:

```json
{"v":1,"uid":"<id user Entaris>","ch":"whatsapp|telegram|panel|cli|jadwal","gf":false,"ts":1790000000,"nonce":"<uuid>","ref":"<opaque chat/session ref, opsional>"}
```

- `uid` = id user Entaris (engine AIRA memetakan identitas channel -> user id; **nomor WhatsApp/Telegram tidak disimpan di Entaris**).
- `gf` = *group floor*: engine AIRA memakai anggota grup berprivilese terendah sebagai `uid`. Bila `gf=true`, level `direct` diturunkan menjadi `standard` (tulis/kritis selalu lewat persetujuan).
- `ts` epoch detik. **TTL 120 detik**; `ts` boleh maksimal 30 detik di depan jam server.
- `nonce` **sekali pakai**. Disimpan di tabel `mcp_nonces` (unique `(token_id, nonce)`): insert unik = atomik lintas replika dan tahan restart; dibersihkan scheduler tiap jam (retensi = TTL + skew). Dipilih dibanding Map in-memory karena TTL 120 detik akan terbuka untuk replay setelah restart bila hanya di memori.
- Verifikasi (urutan): bentuk base64url -> **tanda tangan constant-time** (`timingSafeEqual`) sebelum payload dipercaya -> skema payload -> TTL -> nonce -> user ada/aktif/**terdaftar AIRA** (`airaEnabled`).
- Tanpa assertion: panggilan bertindak sebagai `defaultActorUserId` token (token lama dan token `satu_orang`), channel `cli`. Tanpa aktor default, atau pada token `banyak_orang` -> `401 actor_required`. Assertion lengkap (payload + tanda tangan) yang *dikirim tetapi salah* tidak pernah jatuh ke aktor default, begitu juga header yang hanya terisi salah satunya. Pengecualian: pasangan **di dalam argumen** yang tidak lengkap dianggap tidak dikirim, jadi pada token yang punya aktor default panggilannya berjalan atas nama aktor default; server menulis peringatan `actor_incomplete` di log.
- **Alternatif pembawa** untuk klien yang hanya punya header statis (lihat [PANDUAN-KLIEN-MCP.md](PANDUAN-KLIEN-MCP.md)): assertion yang sama boleh dikirim di `params.arguments._entaris_actor` + `_entaris_actor_sig` pada `tools/call`. Kunci itu dibuang sebelum tool dijalankan; keamanan identik (HMAC + TTL + nonce, model AI tidak memegang secret sehingga tak bisa memalsukan). Header menang bila keduanya ada.
- **Satu permintaan, satu orang.** Satu kiriman JSON-RPC boleh berisi beberapa `tools/call` milik orang yang sama. Bila identitas di dalamnya (argumen, atau header + argumen pada kiriman berisi beberapa panggilan) menyebut dua orang berbeda, seluruh kiriman ditolak `400 actor_mixed`: tidak ada yang dijalankan dan nonce belum terpakai, jadi panggilan yang sama bisa dikirim ulang terpisah per orang. Panggilan tanpa identitas sendiri tidak menyebut siapa pun: ia berjalan atas nama identitas kirimannya (header, atau assertion lengkap pertama di argumen), dan baru atas nama aktor default bila satu kiriman itu tidak membawa identitas sama sekali.

Kode galat (HTTP + JSON-RPC `error.data.code`): `token_missing|token_invalid|token_revoked|token_expired` (401), `actor_assertion_malformed|actor_signature_invalid|actor_assertion_expired|actor_assertion_future|actor_nonce_replayed|actor_required` (401), `actor_unknown|actor_inactive|actor_not_registered|actor_not_allowed|actor_not_confirmed|actor_privileged|actor_service_account` (403; empat yang terakhir dari batas token), `agentic_disabled` (503), `actor_mixed` (400), `rate_limited` dan `token_attempts_limited` (429, `Retry-After`), `payload_too_large` (413), `method_not_allowed` (405). Setiap 401 membawa `WWW-Authenticate: Bearer realm="entaris-mcp"`, ditambah `error="invalid_token"` bila tokennya yang salah, dicabut, atau kedaluwarsa. `/.well-known/*` dijawab 404 JSON: Entaris tidak menerbitkan metadata login.

### Batas token

Kolom di `mcp_tokens` (`mcp/tokenLimits.ts`), diperiksa pada setiap permintaan. Batas hanya mempersempit hak orangnya, tidak pernah menambah.

| Kolom | Arti |
|---|---|
| `token_kind` | `banyak_orang`: tiap panggilan wajib bertanda tangan. `satu_orang`: tepat satu orang, tanpa tanda tangan, paling lama 90 hari. `jadwal`: hanya akun layanan, bertanda tangan (lihat *Jadwal*). `NULL`: token lama |
| `allowed_user_ids`, `all_users` | orang yang dipilih, atau semua yang punya Akses AIRA. Orang lain -> `403 actor_not_allowed` |
| `confirmed_user_ids` | bagian dari orang yang dipilih yang boleh dilayani selagi ia super-admin; diisi server saat super-admin menyimpan orang-orangnya, dikosongkan saat orang lain melebarkan token |
| `allow_privileged` | hanya untuk `all_users`: ikutkan orang berhak tinggi (super-admin, atau peran dengan `approval.bypass`, `period.lock`, `rbac.manage`, atau `journal.control`). Tanpa ini -> `403 actor_privileged`. Orang yang dipilih namanya tidak butuh centang ini |
| `max_tier` | level tertinggi lewat token ini (`read`, `standard`); `NULL` = mengikuti level orangnya. Level efektif = yang terendah dari keduanya, lalu lantai grup. Nilai yang tidak dikenal kode = hanya membaca |
| `allowed_toolsets` | kosong = semua. Tool di luar daftar ditolak (juga bacaan, `panggil_tool`, dan pratinjau) dan tidak tampil |

- **Token baru** wajib memilih orang atau `allUsers`, berlaku 180 hari bila tidak diisi. Pengguna Langsung yang dipilih tetap langsung.
- **Token lama** (`token_kind` NULL) tidak berubah: `all_users` dan `allow_privileged` menyala, aktor default tetap jalan tanpa tanda tangan. Layar memberi lencana "Belum dibatasi" (`unlimited`) dan tombol "Batasi token ini". Aktor defaultnya harus termasuk orang yang dipilih.
- **Super-admin.** Membuat token yang bisa bertindak sebagai super-admin dan melebarkannya (orang, level, toolset, atau masa berlaku yang lebih panjang) hanya bisa dilakukan super-admin dari sesinya sendiri: `403 TOKEN_SUPER_ADMIN_ONLY`. Begitu juga memutar secret token **baru** semacam itu; secret token lama tetap boleh diputar pemegang `rbac.manage`. Mereka juga tetap boleh mengganti nama, mempersempit, memperpendek, dan mencabut. Token yang sudah ada tetap jalan.
- **Orang yang naik menjadi super-admin** sesudah namanya dipilih tetap dilayani bila yang memilihnya super-admin, atau bila tokennya token lama yang sebelumnya berlaku untuk semua orang. Bila yang memilihnya bukan super-admin, panggilannya dijawab `403 actor_not_confirmed` sampai seorang super-admin menyimpan token itu dari tombol "Ubah" (`PATCH` yang memuat `allowedUserIds`). Konfirmasi super-admin hanya berlaku untuk token seperti saat dikonfirmasi: bila orang lain kemudian menaikkan levelnya, menambah toolset, atau memperpanjangnya, atau memutar secret token **baru**, konfirmasinya gugur (`confirmed_user_ids` dikosongkan). Token itu tetap melayani orang-orangnya, tetapi yang naik menjadi super-admin sesudahnya menunggu konfirmasi lagi. `GET /tokens` menyebut nama yang menunggu (`unconfirmedSuperAdmins`, lencana "Perlu konfirmasi super-admin"), token yang bertindak sebagai super-admin (`actsAsSuperAdmin`), dan pembuatnya (`createdByName`).
- **Pengelola token** dibaca ulang dari `users` dan `roles` saat membuat, mengubah, atau memutar secret, bukan dari JWT yang masih berlaku sampai sehari sesudah akunnya dimatikan atau diturunkan: `403 TOKEN_MANAGER_ONLY`. Token yang kedaluwarsa bisa diberi tanggal baru; yang dicabut tidak.

### Jadwal

Untuk pekerjaan terjadwal tanpa orang di percakapan (`services/serviceAccount.ts`):

- **Jadwal lama tidak berubah.** Jadwal yang berjalan atas nama seseorang tetap memakai token, level, dan hak orang itu; pengguna Langsung tetap langsung. `ch: "jadwal"` pada assertion orang hanya label.
- **Akun layanan "AIRA Otomatis"** dibuat bersama token `jadwal` pertama, bukan oleh migrasi. Ia baris `users` dengan `is_service_account`: tidak bisa login, tidak bisa ditautkan ke Telegram, tidak punya password, paling tinggi level Standar (CHECK di database), dan tidak boleh berperan super-admin. Peran awalnya `Accountant`; Admin boleh menggantinya di *Manajemen Pengguna*. Akun ini tidak tampil di daftar orang (karyawan, atasan, PIC sales, penerima pemberitahuan).
- **Token `jadwal`** hanya bertindak sebagai akun itu, selalu bertanda tangan dengan `uid` akun itu (tombol salin di kartu tokennya), dan kanalnya selalu `jadwal` apa pun isi `ch`. Orang lain di token ini -> `403 actor_not_allowed`; akun itu di token jenis lain, juga token lama -> `403 actor_service_account`.
- **Permintaannya** menyimpan pembuat token di `approval_requests.scheduled_by`, disalin server dari tokennya. Orang itu tidak bisa menyetujuinya atau menutup Perlu Cek-nya, juga sebagai super-admin dengan alasan (`403 APPROVAL_SCHEDULE_OWNER`), tetapi boleh menolaknya. Larangan itu tidak berpindah ke pembuat lain: pengajuan yang diminta revisi, dan draf produksi (`production_run_drafts.scheduled_by`), hanya bisa diajukan jadwal buatan orang yang sama (`409 SCHEDULE_OTHER_MAKER`). Secret token jadwal juga hanya bisa diputar pembuatnya, bukan super-admin lain (kode yang sama): dengan secret itu orang lain bisa mengajukan atas nama pembuatnya, lalu menyetujuinya sendiri. Bila pembuatnya pergi, buat token jadwal baru dan cabut yang lama. Hasilnya diberitahukan kepadanya, karena akun layanan tidak punya pembaca; bila ia tidak aktif atau tidak lagi punya `approval.view_all`, super-admin yang aktif menerimanya. Akun layanan sendiri tidak bisa memutus pengajuan di menu Persetujuan.
- **Pengajuan dana** tidak bisa dibuat akun layanan (`403 SERVICE_ACCOUNT_FIXED`): yang mempertanggungjawabkannya harus orang. Akun itu juga tidak bisa menyetujui, menolak, mengembalikan, membayar, atau mengatur akunnya, termasuk pertanggungjawabannya, juga bila toolnya disetel `auto` atau panggilannya disetujui orang: larangan memproses pengajuan sendiri hanya melihat pengajunya, yang bisa saja pembuat jadwal itu.

### Registrasi pengguna AIRA

`User.airaEnabled` (default `false`), `User.airaTier`, `User.airaJabatan` (diatur di *Manajemen Pengguna*):

| Level | Perilaku |
|---|---|
| `read` (Baca saja) | hanya tool `risk=read`; tool tulis tidak tampil di `tools/list` dan ditolak bila dipanggil |
| `standard` (Standar) | read dan kelas `bebas` langsung (draf, pengajuan, dan langkah ringan seperti `so_submit`, `quot_send`, `party_create`); write lain dan **semua critical** masuk antrian persetujuan |
| `direct` (Langsung) | write/critical dijalankan langsung sebagai aktor (tetap RBAC + gate normal handler; UI memberi peringatan) |

**Kelas tool** (`server/src/mcp/toolPolicy.ts`, satu-satunya tempat keputusan per panggilan): `kendali` (24 tool yang memutus persetujuan atau mengendalikan pembukuan), `bebas` (langsung di level Standar), `biasa` (write lain tanpa pengaruh ke angka), `uang` (critical lain dan write yang mengubah posting berikutnya). Tool yang tidak terdaftar = `uang`. Kelas ditulis sebagai daftar nama, tidak pernah diturunkan dari teks dokumentasi, dan tidak mengubah apa pun untuk level Langsung selama pilihan pengaman mati. Di chat grup, sembilan langkah ringan (`so_submit`, `quot_send`, `quot_accept`, `quot_reject`, `proforma_send`, `notif_read`, `notif_read_all`, `party_create`, `inv_item_create`) tetap menunggu persetujuan.

**Satu dokumen, satu persetujuan** (`DOCUMENT_APPROVAL_TOOLS`): rute `pi_create`, `pi_revise_price`, `sret_create`, `pret_create`, `prod_draft_post`, `prod_run_update`, dan `si_close_remainder` sendiri meminta persetujuan dokumen untuk peran tanpa `approval.bypass`, dari layar maupun dari agen. Di level Standar panggilannya langsung ke rute itu, jadi hanya ada satu permintaan (dokumennya), bukan `ai_tool:*` lebih dulu; level Langsung memang sudah begitu. Setelan `must_approve` pada tool itu dianggap terpenuhi oleh persetujuan dokumennya (`documentApproval: true` di `GET /api/ai/config/tools`); di level Langsung `cari_tool` dan `pratinjau_tool` tetap menyebutnya `persetujuan` selama setelan itu ada. Peran dengan `approval.bypass` di level Standar dan chat grup tetap lewat antrian `ai_tool:*`. Tes memindai setiap pembuat permintaan persetujuan; rute baru harus masuk daftar atau dikecualikan dengan alasan.

Override per tool (`AiToolConfig`): `enabled=false` menyembunyikan tool; tier `must_approve` memaksa antrian untuk semua level (kecuali `att_upload_link`: ditolak, karena tautannya tidak bisa dikirim sesudah disetujui); tier `auto` membuat tool langsung dijalankan (kecuali level `read`). `PATCH` hanya mengubah kolom yang dikirim; `null` mengembalikan kolom itu ke bawaan registry.

**Izin efektif satu panggilan = RBAC role user (modul + capability, dijalankan oleh handler asli) ∩ matriks tier di atas.** `tools/list` hanya memuat tool yang lolos modul/capability role + level AIRA; handler asli tetap penentu akhir.

## Alur eksekusi

```
Engine AIRA --POST /mcp (Bearer + assertion)--> gerbang: token -> kill switch -> rate limit -> satu orang -> aktor
   tools/call:
     meta-tool            -> hasil langsung
     tool domain:
       tier read / draft  -> handler asli (loopback HTTP, JWT 120 dtk atas nama aktor) -> hasil
       tier queue         -> ApprovalRequest `ai_tool:<nama>` (payload {tool,args,handler,confirm,actor,via:'mcp'})
                             -> hasil `pending_approval` + approvalId + teks konfirmasi
   catat McpCallLog (hash argumen, keputusan, durasi, approvalId)

Manusia di Entaris > Persetujuan:
   Setuju -> services/approvalDecision.ts -> mcp/approve.ts: klaim atomik Pending->Executing,
             jalankan panggilan tersimpan lewat handler asli SEBAGAI PENGAJU ASLI (via=mcp di jejak audit),
             tandai Approved + simpan hasil. Handler menolak -> kembali Pending + payload.lastError,
             dan pengaju diberi tahu.
   Tolak  -> tidak ada yang dijalankan.
```

- Path `:id` disubstitusi dari argumen (nilai `.`/`..`/berisi `/` ditolak), sisa argumen -> query (GET/DELETE) atau body JSON.
- Gate yang sudah ada tetap bekerja karena eksekusi lewat handler normal: `needsApproval` (produksi/PI/DO/retur), edit-approval, `requireCap`, RBAC modul, audit trail. Contoh: aktor non-bypass level `direct` memanggil `prod_draft_post` tetap menghasilkan pengajuan `ProductionRun` (202) milik sistem.
- **Rute yang menjawab 202** (`{pendingApproval, request}`: membuat permintaan persetujuan, bukan dokumen): hasil tool tetap `ok`, `status: 202`, `data`, ditambah `diteruskan_ke_persetujuan: true` dan `approvalId` (id permintaan dokumennya), di semua level. Bila itu terjadi saat permintaan `ai_tool:*` disetujui (mis. `do_create` stok minus), permintaan AIRA-nya menjadi Approved tanpa `documentId`, `payload.result.approvalId` dan `forwardedTo` di jawaban menunjuk permintaan dokumen, dan pemberitahuannya menulis "diteruskan ke persetujuan dokumen". Sama untuk Perlu Cek yang dijawab `sudah_tercatat` dan ternyata berakhir 202.
- **`langkah_berikutnya`** (`mcp/nextSteps.ts`): larik `{tool, args, untuk}` pada jawaban yang mengantre dan yang berhasil. Permintaan yang menunggu -> `appr_request_get` dengan id-nya; dokumen yang jadi -> tool berikutnya di alur yang lazim (PO -> STT -> Invoice Pembelian -> pembayaran; Penawaran -> Pesanan Penjualan -> Surat Jalan -> Invoice -> pembayaran; draft produksi, Buku Kas, pengajuan dana). `args` hanya berisi yang sudah diketahui server. Bila tujuannya tidak boleh dipakai orang itu, kolomnya tidak ada. Petunjuk saja: tidak menjalankan dan tidak menahan apa pun, di semua level. `appr_request_get` atas pengajuan sendiri menerjemahkan statusnya dengan cara yang sama. `ai_tool:*` yang diminta revisi menyebut tool-nya lagi hanya selama belum ada panggilan lain ke tool itu sesudahnya (`mcp/resentCalls.ts`). Alur baru ditambahkan di `FLOWS`.
- **Siapa yang diberi tahu** saat sebuah permintaan menunggu (`services/approvalNotice.ts`): semua orang yang boleh menyetujuinya menurut `approvalAuthority.assertCanDecide`, bukan hanya peran Admin. Isi permintaannya hanya untuk yang juga boleh membukanya (`approval.view_all`); pemutus tanpa hak itu hanya diberi tahu bahwa haknya kurang, tanpa isi, nilai, atau tombol. Pengajunya hanya bila ia super-admin dan tidak ada orang lain; pembuat jadwal hanya bila tidak ada orang lain; keduanya tanpa tombol Telegram. Bila 3 permintaan dari orang yang sama yang diberitahukan dalam 10 menit terakhir masih menunggu, berikutnya digabung dalam satu pemberitahuan sampai itu dibaca. Permintaan yang tidak pernah diberitahukan (mis. PO) atau sudah diputus tidak dihitung. Perlu Cek selalu diberitahukan sendiri.
- **Gagal dijalankan sesudah disetujui** (`services/approvalFailureNotice.ts`): pengaju mendapat pemberitahuan `approval_failed`, sekali per sebab, untuk `ai_tool:*` dan untuk persetujuan dokumen yang diajukan lewat AIRA. Isinya kata-kata server (nama tool, nomor dokumen, sebab paling panjang 500 karakter), bukan teks `confirm`, yang memuat tulisan agen. Akun nonaktif tidak diberi tahu.
- **Tarik, ganti, kembar, kedaluwarsa** (`services/approvalWithdraw.ts`, `mcp/requestAge.ts`, `mcp/requestExpiry.ts`). Tidak ada yang mengubah panggilan langsung biasa di level mana pun:
  - `POST /api/approvals/requests/:id/withdraw` (`appr_withdraw`): pengaju menutup pengajuannya sendiri, jenis apa pun, selama `Pending` atau `NeedsRevision` -> `Withdrawn`. Memakai klaim yang sama dengan keputusan, jadi tarik dan setuju yang bersamaan hanya satu yang menang. PO dan draf produksi kembali ke Draf; PO tidak, selama pengajuan lain masih menunggu untuknya. Mengajukan PO menutup pengajuan yang sudah ada untuk PO itu (`purchaseOrderSubmit.ts`).
  - `menggantikan: <approvalId>` pada tool tulis (di mode ringkas boleh di sebelah `args`; tidak sampai ke rute): yang lama ditutup dalam transaksi yang membuat yang baru, juga untuk persetujuan dokumen (klaim `mcpReplaces` di JWT internal, dibaca `approvalOrigin.requestOriginInTx`). Panggilan yang langsung dijalankan menutup yang lama lebih dulu, supaya keduanya tidak pernah tercatat. 409 `APPROVAL_NOT_REPLACEABLE` bila yang lama sudah disetujui, berjalan, atau sudah punya pengganti, termasuk panggilan langsung yang berhasil atau belum pasti; sesudah ditolak pasti, penggantinya boleh dikirim lagi. Kunci yang sudah dipakai dan baru sekarang membawa `menggantikan` menutup yang lama tanpa menjalankan apa pun (`mcp/replaceCall.ts`; id-nya disimpan di `result_json` barisnya). Tool `/api/approvals/*` tidak menerimanya (400).
  - Permintaan `ai_tool:*` yang sama persis (orang, tool, argumen) dalam 10 menit dijawab dengan yang sudah ada: `sudah_diajukan: true`. `memangKembar: true` melewatinya. Bila yang lama sudah disetujui, yang baru tetap diajukan, dengan `peringatan`. Permintaan biasa tidak pernah menjawab untuk yang ditahan pengaman.
  - `ai_tool:*` menyimpan `payload.expiresAt` (7 hari; `berlaku_sampai` di jawaban). Pekerjaan per jam (dan sekali saat server mulai) menutup yang lewat -> `Expired` dan memberi tahu pengaju. Menyetujui yang sudah lewat menutupnya juga, tanpa menjalankan. Yang kembali menunggu sesudah gagal dijalankan atau Perlu Cek mendapat 7 hari lagi. Permintaan dari sebelum aturan ini dan persetujuan dokumen tidak pernah kedaluwarsa.
  - Mencabut token dengan `{rejectRequests: true}` juga menolak semua permintaannya yang menunggu, semua jenis, sebagai orang yang mencabut; tanpa itu semuanya tetap menunggu. Yang tidak boleh ia tolak disebut di `requests.failed`.
- Validasi cepat (enum, wajib, tipe dasar) dilakukan **sebelum** antrian agar kesalahan argumen tak baru ketahuan saat approver menyetujui.
- Hasil dibatasi 60.000 karakter: daftar dipotong dengan `complete: false`, keterangan, dan `ulangi_dengan` yang melanjutkan tepat sesudah baris terakhir yang tampil (`mcp/resultPaging.ts`). Teks di dalam hasil diberi `sumber`, dan penanda identitas palsu dinetralkan (`mcp/resultSource.ts`). Rahasia disamarkan (`utils/redact.ts`), galat handler (Bahasa Indonesia) diteruskan apa adanya sebagai `isError`, tidak pernah HTTP 500 ke klien MCP.
- **Pengulangan aman** (`mcp/callLog.ts`, `mcp/retry.ts`), untuk semua level dan tanpa tombol:
  - `idempotencyKey` (opsional, tool write/critical) milik satu orang + tool + argumen, berlaku lintas token. Panggilan ulang yang persis sama mengembalikan hasil pertama (`replayed:true`). Tool atau argumen lain dengan kunci itu ditolak (`IDEMPOTENCY_KEY_REUSED`); orang lain dengan kunci yang sama mendapat transaksinya sendiri. Di mode ringkas kunci boleh ditaruh di sebelah `args`; nilai yang tidak bisa dipakai di sana (null, kosong, bukan teks, lebih dari 100 karakter) diabaikan.
  - Penolakan pasti (4xx) melepas kunci. Timeout, koneksi putus, dan 5xx = hasil belum pasti: keputusan `uncertain`, jawaban `needs_check: true` + `code: OUTCOME_UNCERTAIN` + `periksa_dengan` (tool baca) + `petunjuk`.
  - Kunci yang sama sesudah itu **tidak pernah** menjalankan ulang. Hasil aslinya dicari lewat `idempotency_keys` (rute menerima `Idempotency-Key: mcp:<sha256(orang, kunci)>`, atau `mcp-auto:<id baris>` untuk panggilan tanpa kunci).
  - Kunci buatan Entaris (`approval:<id permintaan>`, `mcp:...`, `mcp-auto:...`) hanya diterima dari panggilan miliknya sendiri; sesi lain yang mengirim awalan itu ditolak 400 `IDEMPOTENCY_KEY_INVALID`, karena catatannya dibaca sebagai bukti bahwa panggilan itu sudah jalan. `idempotencyKey` dari agen tidak terpengaruh: nilainya selalu di-hash dulu.
  - Panggilan yang persis sama dengan kunci baru atau tanpa kunci, dalam 24 jam sesudah hasil belum pasti, ditahan sampai membawa `sudahDicek: true` (argumen ini tidak sampai ke rute). `sebelumnya.status`: `tercatat` (dengan `id`/`nomor`), `diajukan` (baru permintaan persetujuan, dengan `approvalId`), `masih_berjalan` (petunjuknya menunggu dulu; `sudahDicek` baru disebut sesudah 5 menit), atau `belum_pasti`. Agen melanjutkan sendiri; tidak ada permintaan persetujuan.
  - `sudahDicek: true` selalu dijalankan. Bila server tahu panggilan pertama masih berjalan atau sudah tercatat, jawabannya membawa `peringatan`.
  - Argumen lain sesudah hasil belum pasti, panggilan kembar tanpa kunci dalam 10 menit, dan panggilan kembar berkunci baru selagi yang pertama belum selesai, tetap dijalankan dengan `peringatan`. Panggilan tanpa kunci tetap jalan walau riwayatnya tidak bisa dibaca atau ditulis.
  - Restart: panggilan `inflight` dari proses sebelumnya menjadi `uncertain`.
  - Merapikan riwayat (opsional): `POST /api/ai/mcp/calls/:id/resolve {outcome: sudah_tercatat | belum_tercatat, notes?}` oleh pemegang hak memutus persetujuan, tidak lewat AIRA, dicatat di jejak audit.
  - Kembali ke versi sebelum ini: versi itu tidak mengenali kunci baru (berawalan orang), jadi panggilan lama yang dikirim ulang akan berjalan lagi. Matikan AIRA, periksa dan tutup dulu panggilan `uncertain`, dan minta agen tidak mengirim ulang panggilan dari sebelum pergantian. Kunci lama tanpa awalan yang berstatus `uncertain` akan dijawab sukses oleh versi itu; ubah dulu dengan `UPDATE mcp_call_logs SET decision = 'inflight' WHERE decision = 'uncertain' AND idempotency_key IS NOT NULL;` selagi server berhenti.
- **Pilihan pengaman Admin** (`services/airaSwitches.ts`, tabel `aira_switches`): penjaga yang membatasi agen lebih dari levelnya. **Semua mati** sampai super-admin menyalakannya di Pengaturan > AIRA (MCP) > "Pengaman dan fitur lanjutan"; tidak ada baris = mati, dan migrasi, seed, atau variabel lingkungan tidak pernah menyalakannya. Selama mati, keputusan tier di atas tidak berubah. Dibaca pada tiap panggilan tulis tanpa cache.
  - `wajib_kunci`: panggilan tulis tanpa `idempotencyKey` ditolak di semua level (`IDEMPOTENCY_KEY_REQUIRED`). `pratinjau_tool` dan bacaan tidak terpengaruh.
  - `tahan_sesudah_tak_pasti`: selama orang itu punya panggilan `uncertain` di tool yang sama (juga sesudah `sudahDicek`), setiap panggilan berikutnya ke tool kelas `uang` atau `kendali` menjadi permintaan persetujuan yang hanya diputus orang (`pending_approval` + `ditahan_oleh`), juga yang memang akan antre (level Standar, grup, `must_approve`). Pemberitahuannya meminta pemutus mengecek dulu apakah transaksinya sudah tercatat. Panggilan yang persis sama tetap dijawab `needs_check` lebih dulu. Lepas sesudah kunci yang sama menemukan hasil aslinya atau orang menutup panggilan itu di riwayat.
  - `putusan_oleh_orang`: 14 tool yang memutus (`appr_approve`, `payreq_approve`, `gmr_approve`, dan sejenisnya) ditolak untuk agen di semua level dan hilang dari `tools/list`. Jawabannya `HUMAN_ONLY` + `layar` (tautan ke layarnya).
  - `kendali_oleh_orang`: sama untuk 10 tool kendali pembukuan (tahun buku, kunci periode, akun sistem, saldo awal, aturan persetujuan, data perusahaan), `pay_record` dengan `isOpeningBalance`, dan `coa_create` dengan `mapAsCash`.
  - Kedua pilihan itu juga ditegakkan di rutenya (`middleware/humanOnly.ts`): sesi `via=mcp` dijawab 403 `HUMAN_ONLY`. Permintaan AIRA yang sudah antre untuk tool itu kembali ke Pending bila disetujui selama pilihannya menyala. Pilihan tidak terbaca = 409 `AIRA_GUARDS_UNREADABLE`, tidak ada yang dijalankan.
  - `kunci_auto`: setelan `auto` pada kelas `uang` dan `kendali` ditolak (409 `AIRA_AUTO_LOCKED`) dan yang sudah ada diabaikan. Level Langsung tidak terpengaruh.
  - `tahan_antrean_dicabut`: permintaan dari AIRA yang membawa peringatan asal (lihat di bawah) tidak bisa disetujui (409 `AIRA_REQUEST_HELD`), dari layar, Telegram, maupun agen; tetap Pending dan masih bisa ditolak. Token yang hanya kedaluwarsa tidak menahan.
  - `batas_pending`: permintaan ke-21 yang menunggu dari satu orang lewat AIRA ditolak (409 `AIRA_PENDING_LIMIT`), untuk `ai_tool:*` dan persetujuan dokumen, juga di level Langsung. Pengajuan dari layar tidak dihitung; `ai_tool:*` dari sebelum kolom asal ada dihitung. Persetujuan dokumen yang lahir dari permintaan AIRA yang baru disetujui tidak ditolak, karena menggantikan permintaan itu.
  - Permintaan yang lahir dari pilihan pengaman ditandai server di payload (`hanya_orang`) dan hanya bisa diputus dari sesi manusia; `appr_approve`, `appr_reject`, dan `appr_request_revision` dijawab 403 `APPROVAL_HUMAN_ONLY`. Permintaan lain tidak terpengaruh.
  - Tabel belum ada = semua mati. Galat baca lain: bacaan jalan, panggilan tulis dan pratinjaunya dijawab "coba lagi" tanpa dijalankan.
  - Mengubahnya: super-admin aktif (dibaca ulang dari `users`), sesi tanpa `via`, alasan minimal 10 karakter, satu transaksi dengan baris audit `AIRA_SWITCH_CHANGED`. Bila audit gagal ditulis, mengetatkan tetap jadi dan melonggarkan batal.
- **Asal permintaan** (`services/approvalOrigin.ts`): `approval_requests.via`, `mcp_token_id`, `mcp_tool`, `channel`, `ref`, `scheduled_by` diisi dari sesi (JWT internal membawa id token) di setiap pembuat dan saat diajukan ulang, tidak pernah dari badan permintaan. Layar dan pemberitahuan menulis "diajukan lewat AIRA".
- **Isi permintaan yang menunggu** (`mcp/requestSummary.ts`, keluarga di `mcp/requestFamilies.ts`): saat diantrekan, server menyusun `payload.summary` dan mengisi `approval_requests.amount`, `amount_state`, `content_hash`. Angkanya dari fungsi hitung yang dipakai rutenya, namanya dari database. `confirm`, `notes`, dan pemberitahuan (juga Telegram) tidak pernah memuat teks yang ditulis agen: di judul diganti `[teks agen]`, isinya ada di `teksAgen`. Itu berlaku juga untuk teks bebas dari rekaman yang ditunjuk (ringkasan aktivitas, judul perintah kerja, keterangan baris; `freeText` di `mcp/docLabels.ts`): judul memakai kode atau `#` + 8 karakter. Setiap argumen yang dikirim ada di ringkasan: dinyatakan keluarganya (`states`), di `kolom`, atau di `teksAgen` (juga daftar dan objek). Grup Telegram hanya menerima judul dan tautan (`groupMessage`), tanpa nilai, pihak, rekening, dan baris dari ringkasan. Keluarga: `pay_record`, `gr_create`, `si_create`, `do_create`, `je_create`, `kas_draft_posting`, `payreq_pay`; data master `tanpa_nilai`; selebihnya `tidak_diketahui`, tanpa tombol di Telegram. `amount` tidak lagi diambil dari argumen bernama `amount`. Panggilan yang berjalan langsung tidak melewatinya.
- **Sidik isi**: permintaan yang hanya menunjuk draf buku kas, draf produksi, atau pengajuan dana menyimpan sidik isinya; STT dengan baris tanpa harga menyimpan nilai per baris (dari harga PO atau rata-rata stok) yang dibaca pemutus (`services/goodsReceiptEstimate.ts`), juga bila harganya belum ada. Nilai per baris itu disimpan pula di `payload.fixedContent`: pengeluaran barang membulatkan nilai stok ke sen dan menggeser rata-ratanya, jadi selisih sampai Rp 1 per baris (lebih bila stoknya tinggal sedikit, paling banyak 0,001% nilainya) dianggap sama. Bila isi atau harganya berbeda saat disetujui, tidak ada yang dijalankan (409 `REQUEST_CONTENT_CHANGED`, tetap Pending). Catatan pemeriksaan pada baris buku kas (galat, dugaan duplikat dan konfirmasinya) bukan isi. Tidak diperiksa bila permintaan itu sudah pernah berjalan (kunci `approval:<id>` ada) atau diajukan sebelum kolomnya ada. Perubahan di antara pemeriksaan dan eksekusi tidak tertangkap.
- **Lampiran permintaan** (`services/requestAttachments.ts`, `mcp/requestDocument.ts`): berkas pada `approval_request` pindah ke dokumen yang dibuat atau diubah persetujuannya, untuk semua tipe dokumen dan untuk `ai_tool:*` (dokumennya dari rute, argumen, dan jawaban tool); pengajuan tanpa payload hanya bila pengajunya berhak melampirkan ke dokumennya; 202 memindahkannya ke permintaan dokumennya. Dilakukan sesudah keputusan tersimpan; bila gagal, berkas tetap di permintaannya. Mengunggah mengunci permintaan atau draft buku kasnya sebentar dan memeriksa ulang statusnya, jadi berkas yang datang bersamaan dengan keputusan atau posting ikut pindah atau ditolak.
- **Peringatan saat menyetujui** (`mcp/originState.ts`): AIRA dimatikan, token dicabut, tool dimatikan, akun pengaju dinonaktifkan, atau pengaju kehilangan akses AIRA / turun ke Baca saja sejak permintaan dibuat -> `originWarnings` di daftar, detail, dan jawaban persetujuan. Di Telegram tombol Setuju lalu menampilkan peringatannya dulu, dengan tombol "Tetap setujui". Bawaannya tetap bisa disetujui. Permintaan dari sebelum kolom ini ada tidak punya id token, jadi pencabutannya tidak terbaca.
- **Prosedur per pekerjaan** (`ai/catalog/procedures.ts`, sumber `docs/ai-tools/_guides/prosedur/`): `dokumen_tool({prosedur})` memberi satu dari sepuluh urutan kerja, dan `tool_tidak_diizinkan` bila ada tool di dalamnya yang tidak boleh dipakai orang itu. `mcp/catalogDocs.ts` (`listProcedures`, `docForProcedure`) satu-satunya pembacanya. Hanya teks: tidak menjalankan dan tidak menahan apa pun.
- **Prompt dan resource MCP** (`mcp/prompts.ts`): prosedur yang sama sebagai `prompts/*`, serta prosedur dan panduan toolset sebagai `resources/*` (`entaris://prosedur/<id>`, `entaris://toolset/<id>`). Isinya sama persis dengan jawaban `dokumen_tool` untuk orang itu, tanpa data bisnis dan tanpa argumen. Yang tampil: toolset yang punya tool untuk orang itu (seperti di `whoami`), dan prosedur yang semua toolset-nya begitu. Prosedur yang semua tool tulisnya mati hilang dari sini dan dari `dokumen_tool`, juga dari pilihan `prosedur` di `tools/list` (daftar ringkas tanpa aktor tetap menyebut semuanya). Nama lain dijawab galat protokol: `-32602` untuk prompt, `-32002` untuk resource. Semuanya butuh aktor; `initialize` tanpa aktor tidak mengumumkan kemampuan ini. Tidak dicatat di riwayat panggilan, sama seperti `tools/list`.
- **Mode ringkas** (`X-Entaris-Tools: compact` atau `?mode=compact`): `tools/list` hanya memuat meta-tool + `baca_tool({tool,args})` + `panggil_tool({tool,args})` dan **tidak butuh aktor**. Wajib dipakai klien yang membatasi konteks: `tools/list` penuh untuk Admin ~770 KB (542 definisi). `baca_tool` menolak semua tool tulis dan kritis di semua level (`READ_TOOL_ONLY`), supaya klien bisa mengizinkan bacaan tanpa bertanya.
- **Tampilan daftar per token** (`mcp_tokens.list_view`, `mcp/listView.ts`): `penuh` (bawaan, juga untuk token lama), `ringkas`, atau `toolset` (meta-tool + toolset di `list_toolsets`). Hanya mengubah isi `tools/list`: tool di luar tampilan mengikuti keputusan yang sama. Header dan query mode ringkas menang atas setelan token.
- **`outputSchema`** semua tool = amplop hasil (`RESULT_ENVELOPE`), tanpa kolom wajib, karena klien menolak hasil yang tidak cocok dengan skemanya.
- **`dokumen_tool` mengikuti yang tersedia** (`toolAccess.describedToolsFor`): tool yang dimatikan Admin dan tool di luar toolset token dijawab tidak ditemukan, baris tentangnya hilang dari panduan, dan penyebutan lain menjadi "(tool tidak tersedia)". Tool yang bukan hak orangnya, atau diserahkan Admin kepada orang, tetap dijelaskan dengan `boleh_dipakai: false`. Alasan penolakan baru di `decideTool` otomatis menyembunyikan tool-nya.

## Keputusan keamanan

| Topik | Keputusan |
|---|---|
| Token | `sha256` saja di DB; tampil sekali; dapat dicabut; kedaluwarsa bawaan 180 hari untuk token baru; dibatasi orang, level, dan toolset (lihat Batas token); `lastUsedAt/IP` (ditulis maks. sekali/menit) |
| Signing secret | AES-256-GCM at-rest, kunci HKDF-SHA256 dari env `MCP_SECRET_KEY` (fallback `JWT_SECRET`). Tampil sekali; **rotate-secret** menggantikan seketika. Memutar `JWT_SECRET` tanpa `MCP_SECRET_KEY` membuat secret lama tak terbaca (wajib rotate semua token) |
| Nonce | tabel DB `mcp_nonces`, insert unik (lihat di atas) |
| Rate limit | jendela geser in-memory per token (`rateLimitPerMin`, default 120). Per proses: multi-replika = batas x jumlah replika. Yang dihitung adalah permintaan HTTP: satu kiriman boleh berisi sampai 100 panggilan. Tiap panggilan dihitung di `/api`: panggilan loopback MCP (dikenali dari JWT internalnya, bukan dari header) punya batas sendiri, 1200/menit per token dan alamat klien, terpisah dari batas 300/menit per alamat milik layar |
| Token tak dikenal | 20 per menit per alamat soket dijawab `401`, selebihnya `429 token_attempts_limited`. Token yang benar dari alamat yang sama selalu diterima. Hanya tercatat di log server (alamat klien + alamat soket, tanpa tokennya) |
| Ukuran | body JSON-RPC maks. 256 KB (413); hasil dipotong 60.000 karakter |
| Tautan berkas | `att_download_link`, `doc_pdf_get`, `att_upload_link` memberi tiket HMAC (5 menit, sekali pakai) untuk `GET /api/files/dl/:ticket` dan `PUT /api/files/ul/:ticket`, tanpa sesi. Tiket unggah terikat pada orang, id token, dokumen, jenis, dan ukuran. Saat berkas datang, sebelum dan sesudah isinya diterima, diperiksa ulang: kill switch, token, Akses AIRA, level, hak dokumen, dan setelan serta batas toolset untuk tool yang digantikan tautan itu (`att_upload`, atau `payreq_attachment_add` untuk pengajuan pembayaran). Gambar yang tidak bisa dibaca ditolak, dan `/uploads` tidak menyajikan folder lampiran. Ukuran dibatasi di memori sebelum menyentuh disk; baris audit `via='mcp'` ditulis bersama lampirannya. Tiket tidak disimpan di jejak audit, riwayat, atau simpanan pengulangan |
| Kill switch | `AiSetting.agenticEnabled=false` -> semua panggilan `503` seketika (dicek tiap request, dicatat) |
| Denylist | endpoint di `catalog/denylist.ts` (auth, user/role admin, backup, import, `/api/ai/*`, ...) tidak ada di registry sehingga tak dapat dipanggil |
| Identitas internal | JWT 120 detik bertanda `via:'mcp'` (+ nama dan id token, channel, tool, approvalId) -> kolom `audit_trail.via` / `via_meta`; IP klien diteruskan lewat `X-Forwarded-For` ke loopback |
| Riwayat | `mcp_call_logs`: token, aktor, channel, **ref** (assertion `ref`, korelasi per giliran chat), tool, risk, **hash** argumen, keputusan (`allowed/queued/denied/error/inflight/uncertain`), HTTP status, durasi, approvalId, **card** (petunjuk kartu hasil). Argumen mentah tak disimpan |
| Jalur lama | `/api/ai/router`, A3 HMAC (`airaApproval`), `x-aira-service-token` (Admin), `AiSetting.serviceToken`, whitelist channel/modul **dihapus**; tabel `ai_whitelist`, `ai_executed_runs` dan kolom lama `ai_settings` ikut dibuang oleh migrasi `2026101500000_aira_legacy_cleanup.sql` |

## Admin REST (`requireCap('rbac.manage')`)

`GET/PUT /api/ai/mcp/status` · `GET/POST /api/ai/mcp/tokens` · `PATCH/DELETE /api/ai/mcp/tokens/:id` (+ `POST .../revoke`) · `POST /api/ai/mcp/tokens/:id/rotate-secret` · `GET /api/ai/mcp/token-people` (pengguna AIRA beserta tanda hak tinggi) · `GET /api/ai/mcp/calls` (halaman `{data,total,page,limit}`; filter `decision,tool,tokenId,actor,startDate,endDate`) · `POST /api/ai/mcp/calls/:id/resolve` · `GET /api/ai/mcp/switches` · `PUT /api/ai/mcp/switches/:key {enabled, reason}` (super-admin). Override per tool: `GET /api/ai/config/tools`, `PATCH /api/ai/config/tools/:name`.

## Konteks & fakta terverifikasi

- Engine AIRA bertindak sebagai klien MCP standar (token statis + assertion per panggilan). Detail koneksi klien: [PANDUAN-KLIEN-MCP.md](PANDUAN-KLIEN-MCP.md).
- Registry: `server/src/ai/aira-tool-router.json` (sumber tunggal) -> [README.md](README.md).

## Tier katalog

| Risk | Tier | Perilaku (level `standard`) |
|---|---|---|
| `read` | Auto | langsung (tetap dibatasi izin pemanggil) |
| `write` | Draft/Approve | langsung bila kelasnya `bebas`, selain itu antrian persetujuan |
| `critical` | Wajib-Approve | selalu antrian persetujuan manusia |

`draftCapable`, `postingEffect`, `confirm_template` menjadi bahan UI persetujuan (teks konfirmasi dirender dari template + argumen).

## Keputusan: engine AIRA menggantikan AIRA Core

**AIRA Core** (agent core LangGraph.js) **digantikan oleh engine AIRA** (Opsi 1 owner). Panel chat Entaris memanggil API engine AIRA (kompatibel-OpenAI) dan menyimpan sesi/pesan sendiri; proxy lama sudah dihapus. Detail: [PANEL-CHAT.md](PANEL-CHAT.md).

**Dipindahkan ke service server Entaris (tahap 2 lanjutan):** logika cashbook-dari-struk (`classifyRows`, `buildCashBookDraft`, `journalBuilder`, `resolvers`) -> tool tulis **`kas_buat_draft_dari_baris`** yang membuat Draft Buku Kas (aturan DR/CR deterministik di server; jurnal baru terbentuk saat manusia memposting); tier `policy.ts`/`AIRA_AUTO_MAX_AMOUNT` -> ambang tier per tool. **Tidak dipindahkan:** memory/RAG dan penjadwal tetap di sisi engine AIRA.

## Tahapan

| Tahap | Isi | Status |
|---|---|---|
| 0 | Katalog lengkap + drift guard | selesai |
| 1-2 | `/mcp`, token + actor assertion, tier, antrian persetujuan, Settings AIRA (MCP), registrasi pengguna | **selesai (dokumen ini)** |
| 2b | Tool buku kas dari nota (`kas_*`: `kas_daftar_akun`, `kas_buat_draft_dari_baris`, `kas_draft_*`) + UI peninjauan Draft Buku Kas | **selesai** (prompts MCP + resource katalog belum) |
| 3 | Panel chat -> API engine AIRA (sesi & pesan disimpan Entaris, blok identitas tepercaya, kartu hasil, memori `chat_*`) | **selesai** ([PANEL-CHAT.md](PANEL-CHAT.md)) |
| 4 | Pensiun aira-core (proxy lama `/api/ai/chat/*`, env `AIRA_CORE_BASE_URL`/`AIRA_API_TOKEN`, jaringan `aira-net`) | **selesai** |
