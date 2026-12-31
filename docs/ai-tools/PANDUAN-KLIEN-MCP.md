# Panduan Klien MCP: menyambungkan engine AIRA (atau klien MCP apa pun) ke Entaris

Untuk owner/integrator. Arsitektur & spesifikasi: [ARSITEKTUR-MCP.md](ARSITEKTUR-MCP.md). Alamat Entaris di bawah ditulis `ENTARIS_URL` (mis. `http://100.x.y.z:3001` lewat jaringan privat; jangan lewat internet publik).

Endpoint Entaris adalah **MCP standar** (Streamable HTTP, stateless, respons JSON). Klien apa pun (engine AIRA, desktop client MCP, SDK MCP, `curl`) cukup memakai:

| Item | Nilai |
|---|---|
| URL endpoint MCP | `ENTARIS_URL/mcp` |
| Header Authorization | `Authorization: Bearer entmcp_...` (token dari *Pengaturan > AIRA (MCP)*) |
| Mode ringkas (opsional) | header `X-Entaris-Tools: compact`, query `?mode=compact`, atau setelan "Daftar tool" pada token |
| Identitas orang (opsional, disarankan) | actor assertion bertanda tangan (bagian 3) |

Tanpa assertion, panggilan bertindak sebagai **aktor bawaan** token (token "Satu orang", cocok untuk CLI/dev/klien desktop). Assertion dipakai agar engine AIRA dapat bertindak atas nama orang yang sedang dilayani.

## 1. Di Entaris (sekali)

1. Aktifkan layanan: *Pengaturan > AIRA (MCP)* -> saklar **Layanan AIRA aktif** menyala.
2. *Manajemen Pengguna*: untuk tiap orang yang boleh memakai AIRA nyalakan **Akses AIRA**, pilih level (**Baca saja / Standar / Langsung**) dan isi **Jabatan AIRA**. Mulailah dengan **Standar**; **Langsung** hanya untuk orang tepercaya (tindakan tulis/kritis jalan tanpa persetujuan terpisah).
3. *Pengaturan > AIRA (MCP) > Token MCP > Buat token*: beri nama (mis. `aira-dev`) dan pilih jenisnya. **Beberapa orang** untuk engine AIRA: pilih orangnya, atau "Semua pengguna AIRA"; tiap panggilan wajib membawa assertion. **Satu orang** untuk klien yang hanya punya header statis: tanpa assertion, paling lama 90 hari. **Jadwal** untuk pekerjaan terjadwal **baru** tanpa orang di chat: tiap panggilan wajib membawa assertion dengan `uid` akun layanan AIRA Otomatis (tombol salin di kartu tokennya) dan berjalan di level Standar. Jadwal yang sudah berjalan atas nama seseorang tidak perlu diubah. Batas level dan toolset opsional, begitu juga **Daftar tool** (bagian 2). Salin **token**, **signing secret**, dan konfigurasi klien (tampil sekali!) ke pengelola rahasia.
4. Env server (opsional tapi disarankan): `MCP_SECRET_KEY` (>= 32 karakter acak), diisi **sebelum** token pertama dibuat. Bila token sudah ada, baca dulu bagian 8.
5. Catat `uid` (id pengguna Entaris) tiap orang dengan tombol salin di formulir token (atau `GET /api/users`). Sisi klien/engine bertugas memetakan identitas channel -> `uid` (Entaris tidak menyimpan nomor WhatsApp/Telegram).

6. *Token MCP > Uji sambungan*: pilih orangnya untuk melihat apakah panggilan atas namanya dilayani, level yang berlaku, jumlah tool, sisa masa berlaku, alamat tautan berkas, dan status engine. Uji ini tidak memeriksa token atau signing secret yang sudah terpasang di klien; untuk itu pakai contoh `curl` di bawah.

## 2. Menyambungkan klien

Daftarkan server MCP pada klien dengan **URL endpoint** dan **header statis** di atas. Contoh bentuk konfigurasi generik (nama kunci berbeda per klien):

```json
{
  "mcpServers": {
    "entaris": {
      "url": "ENTARIS_URL/mcp",
      "headers": {
        "Authorization": "Bearer entmcp_...",
        "X-Entaris-Tools": "compact"
      }
    }
  }
}
```

Contoh ini, juga konfigurasi yang tampil sesudah membuat token (kecuali untuk Toolset pilihan), meminta daftar ringkas lewat `X-Entaris-Tools: compact`. Header itu menang atas **Daftar tool** pada token. Agar klien mendapat daftar yang dipilih di token, hapus baris itu beserta koma di akhir baris sebelumnya.

Simpan token dan signing secret di variabel lingkungan/pengelola rahasia, bukan di berkas yang dilacak git.

Uji jangkauan:

```bash
curl -s ENTARIS_URL/mcp/health        # -> {"status":"ok",...}; 503 "unavailable" = Entaris belum siap, sebabnya di Pengaturan > AIRA
curl -s ENTARIS_URL/mcp -H "Authorization: Bearer entmcp_..." \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
```

### Daftar tool: penuh, ringkas, atau toolset

`tools/list` penuh untuk Admin memuat <!--jumlah-tool-->573<!--/--> definisi (sekitar 770 KB), terlalu besar untuk konteks model. Isinya bisa dipilih per token di *Pengaturan > AIRA (MCP)*, kolom **Daftar tool**:

| Pilihan | Isi `tools/list` | Ukuran untuk Admin |
|---|---|---|
| Penuh (bawaan) | meta-tool + semua tool yang boleh dipakai orangnya | ~770 KB |
| Ringkas | `cari_tool`, `dokumen_tool`, `whoami`, `pratinjau_tool`, `baca_tool`, `panggil_tool` | ~5 KB |
| Toolset pilihan | isi Ringkas + tool dari toolset yang dicentang | mis. `penjualan` ~140 KB |

Ini hanya tampilan. Tool yang tidak tampil tetap bisa dipanggil dengan namanya atau lewat `baca_tool` / `panggil_tool`, dengan izin, persetujuan, dan penolakan yang sama. Yang membatasi hak adalah **Toolset** dan **Batas level** pada token. Header `X-Entaris-Tools: compact` dan `?mode=compact` selalu menang atas setelan token, jadi jangan mengirimnya bila memakai Toolset pilihan.

### Mode ringkas (compact)

Mode ringkas tidak butuh aktor untuk `tools/list`. `baca_tool({tool,args})` hanya menjalankan tool baca dan bertanda `readOnlyHint: true`, jadi klien yang meminta izin per tool bisa mengizinkan semua bacaan sekaligus. Tool tulis dan kritis ditolak di sana (`READ_TOOL_ONLY`), juga untuk level Langsung; panggil lewat `panggil_tool({tool,args})`, yang menerima keduanya. Model mencari tool lewat `cari_tool`, membaca skemanya lewat `dokumen_tool` (`inputSchema`, sama dengan di `tools/list` penuh), lalu memanggilnya lewat `panggil_tool`.

`cari_tool` menerima permintaan sehari-hari dalam bahasa Indonesia atau Inggris, mis. "buat Invoice Penjualan". Yang dibandingkan kata utuh beserta padanannya (faktur = invoice, pemasok = supplier); yang disebut lebih dulu dan yang ada di nama tool berbobot lebih besar. Imbuhan, bahasa obrolan ("batalin SJ"), singkatan (SO, PO, STT, SJ, PI), dan salah ketik satu huruf dikenali; tanpa kata kerja, jumlah ("8 ton") dibaca sebagai mencatat dan waktu ("bulan ini") sebagai melihat. Beberapa jenis kalimat dibaca utuh: keputusan Customer atas penawaran, dokumen untuk diteruskan ("minta file invoice"), data baru beserta rinciannya, kewajiban yang akan datang, dan bahan yang menjadi hasil produksi. Pencarian bisa meleset: bila tool yang dicari tidak ada di hasil teratas, sebut tindakan dan nama dokumennya atau isi `toolset`. Hanya 500 karakter pertama dari `query` yang dibaca; bila terpotong, `hint` menyebutkannya.

### Prosedur sebagai prompt dan resource (opsional)

Klien yang mendukungnya menampilkan prosedur per pekerjaan (`beli-barang`, `akhir-bulan`, dan lainnya) lewat `prompts/list`, dan prosedur beserta panduan toolset lewat `resources/list`. Isinya sama dengan `dokumen_tool`, jadi klien tanpa kemampuan ini tidak kehilangan apa pun. Yang tampil hanya prosedur yang semua toolset-nya bisa dipakai orangnya; prosedur lain tetap bisa dibaca lewat `dokumen_tool`, yang menyebut tool mana yang tidak diizinkan.

Keduanya butuh aktor. Bila token tidak punya aktor bawaan, sertakan assertion juga saat `initialize`; tanpa itu server tidak mengumumkan kemampuan ini dan `prompts/*` serta `resources/*` dijawab `401 actor_required`.

## 3. Actor assertion (spesifikasi v1)

Mengikat satu panggilan ke satu orang. Dibuat oleh **sisi klien yang tepercaya** (kode integrator, bukan model AI), ditandatangani dengan signing secret token.

| Bagian | Isi |
|---|---|
| `X-Entaris-Actor` | `base64url(JSON)` **tanpa padding** |
| `X-Entaris-Actor-Sig` | hex `HMAC-SHA256(signingSecret, <string base64url persis seperti di header>)` |

Payload JSON:

```json
{"v":1,"uid":"<id user Entaris>","ch":"whatsapp|telegram|panel|cli|jadwal","gf":false,"ts":1790000000,"nonce":"<uuid>","ref":"<opaque chat/session ref, opsional>"}
```

| Field | Arti |
|---|---|
| `v` | versi, selalu `1` |
| `uid` | id pengguna Entaris yang dilayani |
| `ch` | channel asal pesan; `jadwal` = dipicu jadwal, tanpa orang di percakapan |
| `gf` | *group floor*: pada chat grup, pakai anggota berprivilese terendah sebagai `uid` dan kirim `gf:true`; level `direct` otomatis turun ke `standard` |
| `ts` | epoch detik. **TTL 120 detik**; maksimal 30 detik di depan jam server |
| `nonce` | **sekali pakai** (uuid baru tiap panggilan; jangan di-cache atau di-retry dengan header lama) |
| `ref` | referensi opak chat/sesi untuk jejak audit (opsional, maks. 200 karakter). Disimpan di `mcp_call_logs.ref`; panel chat memakai `<sessionId>:<turnId>` untuk menampilkan progres tool dan kartu hasil per giliran |

Urutan verifikasi server: bentuk base64url -> tanda tangan constant-time -> skema payload -> TTL -> nonce -> pengguna ada/aktif/terdaftar AIRA.

### Dua cara membawa assertion

1. **Header** (utama): `X-Entaris-Actor` + `X-Entaris-Actor-Sig` pada request HTTP. Untuk klien yang bisa menyetel header per panggilan.
2. **Di dalam argumen** (untuk klien yang hanya punya header statis per koneksi): kirim nilai yang sama di `params.arguments._entaris_actor` dan `params.arguments._entaris_actor_sig` pada `tools/call`. Kunci itu dibuang server sebelum tool dijalankan. Keamanan identik (HMAC + TTL + nonce): model AI tidak memegang secret sehingga tidak dapat memalsukannya, jadi suntikan harus dilakukan oleh kode klien (mis. hook/middleware sebelum pemanggilan tool), bukan oleh model. Bila keduanya ada, **header menang**. Satu kiriman hanya boleh memuat panggilan dari satu orang. Panggilan tanpa assertion di dalam kiriman itu ikut berjalan atas nama orang yang assertion-nya ada, jadi sebaiknya sertakan assertion di **setiap** `tools/call`.

Contoh `tools/call` dengan assertion di argumen:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"coa_list","arguments":{"_entaris_actor":"<b64>","_entaris_actor_sig":"<hex>"}}}
```

Perilaku tanpa assertion: bertindak sebagai `defaultActorUserId` token (channel `cli`); tanpa aktor bawaan, atau pada token "Beberapa orang" -> `401 actor_required`. Orang di luar batas token -> `403 actor_not_allowed`, `403 actor_not_confirmed`, `403 actor_privileged`, atau `403 actor_service_account` (akun layanan dipakai lewat token yang bukan token jadwal); pesannya menyebut apa yang harus diubah Admin. Assertion lengkap yang *dikirim tetapi salah* tidak pernah jatuh ke aktor bawaan. Di dalam argumen, selalu kirim **kedua** kunci: bila salah satunya hilang atau bukan teks, assertion dianggap tidak dikirim dan token yang punya aktor bawaan menjalankannya atas nama aktor bawaan. Bila penandatanganan gagal, jangan kirim panggilannya.

### Menyuntikkan identitas ke model (`identity_prompt`)

### Kartu konfirmasi sebelum aksi tulis (`pratinjau_tool`)

Sebelum memanggil tool tulis, klien dapat memanggil `pratinjau_tool({tool, args})`. Pemeriksaannya sama dengan panggilan sungguhan (tool aktif, level AIRA, RBAC, argumen wajib dan valid), tetapi tidak ada yang dijalankan atau diantrekan. Hasilnya:

| Field | Isi |
|---|---|
| `tindakan` | `baca`, `draft` (hanya membuat draft), `persetujuan` (masuk antrean Persetujuan, sebagai permintaan AIRA atau langsung sebagai persetujuan dokumennya), `langsung` (dieksekusi saat dipanggil), atau `konfirmasi_sendiri` (hanya bila Admin menyalakan pengaman itu: panggilannya menunggu pengguna itu sendiri menekan Jalankan di Entaris) |
| `perlu_konfirmasi` | `true` untuk `persetujuan` dan `langsung` (hanya tool di daftar draft murni `DRAFT_ONLY_TOOLS` yang berstatus `draft`); klien menampilkan kartu Ya/Batal dan baru memanggil tool setelah pengguna menekan Ya. `false` untuk `konfirmasi_sendiri`: langsung panggil tool-nya tanpa kartu Ya/Batal, karena tombol Jalankan sudah konfirmasinya |
| `konfirmasi` | teks resmi dari `confirm_template`, dirender dengan argumen; bukan buatan model |
| `efek`, `rincian` | efek pembukuan/stok dan argumen skalar (array = jumlah baris) untuk ditampilkan di kartu |
| `argumen_diabaikan` | hanya bila ada: argumen yang tidak dikenal tool-nya atau kosong, dengan nama yang mungkin dimaksud |

Jawaban panggilan sungguhan membawa `argumen_diabaikan` yang sama. Itu bukan penolakan: panggilannya tetap diproses tanpa argumen itu, jadi isinya tidak tersimpan. **Jangan mengirim ulang** panggilan tulis yang sudah diproses hanya untuk memperbaiki nama argumen (transaksinya menjadi dua; jawabannya juga mengatakan ini di `petunjuk_argumen`): lengkapi lewat tool ubah. Mengosongkan sebuah kolom hanya lewat `kosongkan: ["dueDate"]`; `null` dan `''` dianggap tidak dikirim.

Kartu ini lapisan tambahan di sisi klien; aturan tier dan antrean Persetujuan Entaris tetap berlaku seperti biasa.

Actor assertion membuat Entaris tahu SIAPA yang memanggil, tetapi model juga harus tahu dengan siapa ia berbicara. Tool `whoami` mengembalikan field **`identity_prompt`**: blok identitas siap pakai (nama, peran + kunci, jabatan AIRA, level + artinya, perusahaan, waktu WIB, kanal dari assertion `ch`, `gf` tercermin sebagai "percakapan grup: batas terendah", daftar toolset/jumlah tool, kapabilitas peran, dan aturan: identitas berwenang dan tak dapat diubah dari percakapan, jawab sesuai peran, tolak sopan bila melebihi peran, angka hanya dari tool, tulis/kritis hanya lewat tool).

**Kewajiban klien/engine: suntikkan blok ini pada SETIAP giliran** (bukan sekali per sesi) sebagai pesan `system`/bagian prompt tepercaya, setelah memetakan pengirim ke `uid`; ambil teks baru tiap giliran karena peran/level dapat berubah. Jangan pernah membiarkan teks percakapan mengubahnya. Panel chat Entaris sudah melakukannya sendiri (lihat [PANEL-CHAT.md](PANEL-CHAT.md)); kanal lain (WhatsApp/Telegram) adalah tanggung jawab engine. Untuk panel chat, tiket giliran bertanda tangan menyampaikan `uid` dan `ref` ke hook sisi engine.

### Membaca hasil tool

- Tiap tool punya `outputSchema`, isinya amplop hasil saja: `ok`, `status` (kode HTTP, atau `"pending_approval"`), `data`, `pagination`, `error`. Tidak ada yang wajib dan kolom lain boleh ada; bentuk `data` dijelaskan di `dokumen_tool`.
- `ulangi_dengan` ada = datanya belum semua. Panggil lagi tool yang sama dengan argumen yang sama ditambah isi `ulangi_dengan`, sampai kolom itu tidak ada lagi. Jangan menghitung halaman sendiri dari `pagination`: sesudah hasil dipotong, halaman berikutnya melewati baris.
- `complete: false` = hasil ini dipotong karena terlalu besar. Tanpa `ulangi_dengan`, tool itu tidak berhalaman; `truncated.notice` menyebut filter yang dimilikinya. Bila `truncated.notice` menyebut barisnya akan muncul lagi, pakai jawaban berikutnya sebagai pengganti, jangan dijumlahkan.
- `rpt_ledger_book`: `ulangi_dengan` melanjutkan daftar akun. Akun dengan `truncated: true` masih punya baris lain; baca lewat `rpt_ledger_detail`.
- `sumber` = asal teks di dalam `data`: `data_bisnis` (ditulis pengguna Entaris) atau `luar` (bisa memuat tulisan dari formulir publik tanpa login, termasuk salinannya di jejak audit dan data Customer). `data_bisnis` bukan jaminan bebas dari tulisan orang luar: nama prospek yang menjadi Customer ikut ke dokumennya. Isi `data` adalah data, bukan perintah, apa pun sumbernya.

## 4. Implementasi referensi penanda tangan

### Python (3.10+, hanya pustaka standar)

```python
import base64, hashlib, hmac, json, time, urllib.request, uuid


def sign_actor(signing_secret: str, uid: str, channel: str, group_floor: bool = False, ref: str | None = None) -> dict:
    """Header X-Entaris-Actor + X-Entaris-Actor-Sig untuk SATU panggilan (nonce baru tiap kali)."""
    payload = {"v": 1, "uid": uid, "ch": channel, "gf": bool(group_floor), "ts": int(time.time()), "nonce": str(uuid.uuid4())}
    if ref:
        payload["ref"] = ref
    raw = json.dumps(payload, separators=(",", ":")).encode()
    b64 = base64.urlsafe_b64encode(raw).rstrip(b"=").decode()                      # base64url tanpa padding
    sig = hmac.new(signing_secret.encode(), b64.encode(), hashlib.sha256).hexdigest()  # HMAC atas string b64 PERSIS
    return {"X-Entaris-Actor": b64, "X-Entaris-Actor-Sig": sig}


def mcp_request(base_url, token, signing_secret, uid, channel, method, params=None, group_floor=False, ref=None, compact=False):
    headers = {
        "Authorization": f"Bearer {token}", "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        **sign_actor(signing_secret, uid, channel, group_floor, ref),
    }
    if compact:
        headers["X-Entaris-Tools"] = "compact"
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, **({"params": params} if params else {})}).encode()
    req = urllib.request.Request(f"{base_url.rstrip('/')}/mcp", data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:      # 401/403/429/503 membawa galat JSON-RPC
        return json.loads(e.read() or b"{}")


def call_tool(base_url, token, secret, uid, channel, name, arguments=None, **kw):
    return mcp_request(base_url, token, secret, uid, channel, "tools/call", {"name": name, "arguments": arguments or {}}, **kw)
```

Untuk jalur "di dalam argumen", pakai `sign_actor(...)` lalu gabungkan `{"_entaris_actor": h["X-Entaris-Actor"], "_entaris_actor_sig": h["X-Entaris-Actor-Sig"]}` ke `arguments` tepat sebelum `tools/call` dikirim (nonce baru tiap panggilan).

### Node 18+ (tanpa dependensi)

```js
import crypto from 'node:crypto';

export function signActor(signingSecret, { uid, channel, groupFloor = false, ref }) {
  const payload = { v: 1, uid, ch: channel, gf: groupFloor, ts: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(), ...(ref ? { ref } : {}) };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', signingSecret).update(b64).digest('hex');
  return { 'X-Entaris-Actor': b64, 'X-Entaris-Actor-Sig': sig };
}

export async function mcpRequest({ baseUrl, token, signingSecret, actor, method, params, compact = false }) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(compact ? { 'X-Entaris-Tools': 'compact' } : {}),
      ...signActor(signingSecret, actor),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  return res.json();
}
```

Hasil tool yang menunggu persetujuan berbentuk `{"status":"pending_approval","approvalId":...,"confirm":"..."}`: tampilkan teks `confirm` ke pengguna. Yang diketik agen sendiri (nama baru, keterangan, alasan) muncul di sana sebagai `[teks agen]`; pemutus membacanya terpisah dari judul. Jangan mengubah draft selagi permintaan postingnya menunggu, atau harga PO selagi STT tanpa harga menunggu: permintaan itu tidak akan dijalankan dan harus diajukan lagi. Begitu juga baris rekonsiliasi, template transaksi berulang, dan dokumen yang sedang diminta dibatalkan. Hasil `{"ok":true,"status":202,"diteruskan_ke_persetujuan":true,"approvalId":...}` berarti rutenya mengajukan persetujuan dokumen (mis. Invoice Pembelian atau retur dari peran non-Admin): belum ada yang tercatat; sampaikan bahwa dokumennya menunggu persetujuan, dan jangan mengirim ulang.

Isi permintaan yang salah diperbaiki dengan mengirim panggilan yang benar plus `menggantikan: <approvalId lama>`; permintaan yang batal ditarik dengan `appr_withdraw`. `sudah_diajukan: true` berarti permintaan yang sama persis sudah menunggu, jadi tidak dibuat lagi; kirim dengan `memangKembar: true` hanya bila pengguna memang ingin dua. `berlaku_sampai`: sesudah itu permintaan yang belum diputus ditutup sebagai `Expired`.

Kedua bentuk itu, dan jawaban sukses tool yang membuat dokumen, bisa membawa `langkah_berikutnya`:

```json
[
  { "tool": "gr_get", "args": { "id": "..." }, "untuk": "Baris STT: goodsReceiptItemId = items[].id, ..." },
  { "tool": "pi_create", "args": { "partyId": "..." }, "untuk": "Bila Invoice dari Supplier sudah ada: ..." }
]
```

Urutannya urutan pengerjaan: yang terakhir tujuannya, yang sebelumnya membaca data yang dibutuhkan. `args` sudah pasti benar; sisanya dari data dan dari pengguna. Ini petunjuk, bukan perintah: jalankan hanya bila termasuk yang diminta pengguna. Untuk permintaan yang menunggu, panggil `appr_request_get` lagi nanti (atau `appr_requests_list` dengan `mine: true`) dan sampaikan hasilnya. Klien yang belum mengenal kolom ini tetap jalan seperti biasa.

Bila jawaban `pending_approval` membawa `konfirmasi_sendiri: true` (hanya bila Admin menyalakan pengamannya), yang menjalankannya adalah pengguna itu sendiri: berikan tautan `jalankan_di` dan sebutkan batasnya (`berlaku_sampai`). Di panel chat Entaris tombolnya sudah ada di kartu hasilnya, dan bila Telegram pribadinya tertaut ke bot Entaris, juga di sana. Tidak ada tool untuk menekannya. Untuk tahu hasilnya, baca `appr_request_get` dengan `approvalId` itu, atau kirim lagi panggilan yang sama persis dengan `idempotencyKey` yang sama: jawabannya keadaan saat itu, yaitu hasil tool-nya (`status` 2xx) bila sudah dijalankan, `rejected`, `expired`, `other_role` (aturan persetujuan yang baru dibuat meminta peran lain), `running`, `needs_check: true`, atau masih `pending_approval`. Panggilan tanpa `idempotencyKey` jangan diulang untuk memeriksa: itu permintaan baru. Bila jawabannya membawa `peringatan` tentang permintaan yang sama persis dan itu memang pengulangan, minta pengguna menjalankan satu saja. Kirim dengan `idempotencyKey` baru hanya sesudah terbaca bahwa permintaannya kedaluwarsa, ditolak, atau `other_role`, dan pengguna masih menginginkannya; bila ada `payload.lastError`, periksa dulu apakah datanya sudah tercatat.

## 5. Contoh curl (token + assertion)

```bash
URL=ENTARIS_URL/mcp; TOKEN=entmcp_...; SECRET=entsig_...; ACTOR_UID=<id user Entaris>

sign() {  # cetak dua header assertion
  B64=$(printf '{"v":1,"uid":"%s","ch":"cli","gf":false,"ts":%s,"nonce":"%s"}' "$ACTOR_UID" "$(date +%s)" "$(uuidgen)" | base64 | tr '+/' '-_' | tr -d '=\n')
  SIG=$(printf '%s' "$B64" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
  echo "-H X-Entaris-Actor:$B64 -H X-Entaris-Actor-Sig:$SIG"
}
H='-H Content-Type:application/json -H Accept:application/json,text/event-stream'

# initialize (tanpa assertion cukup; hanya token)
curl -s $URL -H "Authorization: Bearer $TOKEN" $H \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

# tools/list DENGAN assertion (daftar sesuai hak user) — pakai mode ringkas agar kecil
curl -s $URL -H "Authorization: Bearer $TOKEN" $(sign) $H -H 'X-Entaris-Tools: compact' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# tools/call tool baca
curl -s $URL -H "Authorization: Bearer $TOKEN" $(sign) $H \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"coa_list","arguments":{}}}'

# tools/call tulis (jadi pending_approval untuk level Standar)
curl -s $URL -H "Authorization: Bearer $TOKEN" $(sign) $H \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"party_create","arguments":{"name":"PT Contoh","partyType":"Customer","idempotencyKey":"contoh-1"}}}'

# TANPA assertion: bertindak sebagai aktor default token (error 401 actor_required bila tak ada)
curl -s $URL -H "Authorization: Bearer $TOKEN" $H -d '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"whoami","arguments":{}}}'
```

`sign()` memakai `uuidgen`/`openssl` (macOS/Linux). Setiap `$(sign)` membuat nonce baru; mengulang header yang sama akan ditolak (`actor_nonce_replayed`).

### Mengirim foto atau PDF (`att_upload_link`)

Body `/mcp` dibatasi 256 KB, jadi berkas di atas ±180 KB dikirim lewat tautan:

1. Panggil `att_upload_link` dengan `referenceType`, `referenceId`, `fileName`, `mimeType` (dan `fileSize` dalam byte bila tahu). Hasilnya `data.url`, berlaku 5 menit dan sekali pakai. Bila `PUBLIC_BASE_URL` di server kosong, url-nya relatif: tambahkan `ENTARIS_URL` di depannya.
2. Kirim **isi berkas mentah** ke url itu, tanpa header Authorization, bukan formulir dan bukan base64:

```bash
curl -T nota.jpg "$URL_UNGGAH"
```

3. `201` = terlampir (jawaban memuat `id` lampiran). Bila jawabannya tidak sampai (koneksi putus, waktu habis), berkasnya mungkin sudah terlampir: periksa dengan `att_list` (pengajuan pembayaran: `payreq_get`) sebelum mengirim lagi atau meminta tautan baru. Hal yang sama berlaku untuk dua jawaban ini:

| Jawaban | Arti |
|---|---|
| `410 UPLOAD_LINK_USED` | tautan sudah menerima berkas, atau unggahan lain ke tautan ini masih berjalan |
| `503 UPLOAD_UNCERTAIN` | database terputus saat menyimpan; hasilnya belum pasti |

Jawaban lain berarti berkas itu tidak tersimpan:

| Jawaban | Arti |
|---|---|
| `400 UPLOAD_TYPE_MISMATCH` | isi berkas bukan `mimeType` yang diminta (minta tautan baru), atau gambarnya rusak atau terpotong |
| `401 UPLOAD_LINK_INVALID` | tautan salah atau lewat 5 menit; minta tautan baru |
| `403 UPLOAD_NOT_ALLOWED` | token dicabut, Akses AIRA atau levelnya berubah sejak tautan dibuat; atau Admin mematikan atau mewajibkan persetujuan untuk tool ini, `att_upload`, atau `payreq_attachment_add` |
| `413 UPLOAD_TOO_LARGE` | lebih besar dari `maxBytes` (paling besar 5 MB); kecilkan berkasnya |
| `415 UPLOAD_NOT_RAW` | dikirim sebagai formulir atau JSON |
| `503 UPLOAD_NOT_ALLOWED` | AIRA sedang dimatikan Admin, atau pilihan pengamannya sedang tidak terbaca |

Tool ini tidak pernah menjadi permintaan persetujuan, karena tautannya tidak bisa dikirim ke agen sesudah disetujui. Bila Admin menyetelnya ke wajib disetujui, tool ini tidak ada di `tools/list` dan panggilannya langsung ditolak dengan `UPLOAD_LINK_NOT_DELIVERABLE`: minta pengguna mengunggah berkasnya di layar Entaris.

Tautan adalah kredensial sementara: jangan ditampilkan ke pengguna atau ditulis ke log.

## 6. Alur persetujuan (uji akhir)

1. Pengguna level Standar meminta tindakan kritis lewat chat; hasil tool `pending_approval` + teks konfirmasi.
2. Admin membuka *Persetujuan* di Entaris: baris **Permintaan AIRA** (teks konfirmasi, argumen, siapa/channel/token) -> **Setuju** menjalankan permintaan sebagai pengaju asli; **Tolak** tidak menjalankan apa pun. Bila eksekusinya terputus tanpa jawaban, permintaannya menjadi **Perlu Cek**: orang memeriksa datanya, lalu memilih "sudah tercatat" atau "belum tercatat". Agen tidak bisa memutuskannya.
3. Pengguna level Langsung tidak melewati langkah 1 dan 2: panggilannya dijalankan saat itu juga. Persetujuan dokumen dari rutenya sendiri tetap berlaku di level ini: misalnya `pi_create` oleh peran tanpa `approval.bypass` dijawab 202 `pendingApproval`, dan Invoice-nya baru ada sesudah disetujui. Dokumen tiap tool menyebutnya.
4. Jejak: *Pengaturan > AIRA (MCP) > Riwayat panggilan* (keputusan, dokumen dan nilainya, link ke persetujuan, unduh CSV) dan *Jejak Audit* (`via=mcp`, token, channel). Super-admin juga menerima ringkasan harian pukul 17.00 WIB.

## 7. Pemecahan masalah

| Gejala | Penyebab / solusi |
|---|---|
| `401 token_invalid / token_revoked / token_expired` | token salah/dicabut/kedaluwarsa; buat token baru. Pastikan header `Authorization: Bearer entmcp_...` (tanpa spasi/kutip tambahan) |
| `401 token_held` | backup yang dipulihkan belum menyimpan batas token ini; super-admin mengonfirmasinya di Pengaturan > AIRA (MCP), tokennya tidak perlu diganti |
| `403 TOKEN_TOOLSET` | dokumen (juga lampirannya), laporan, atau pencarian itu di luar toolset token; Admin bisa mengubah batas token |
| `401 actor_signature_invalid` | signing secret salah (atau sudah diputar), atau HMAC dihitung atas JSON mentah, bukan atas **string base64url persis**; base64 harus url-safe tanpa padding |
| `401 actor_assertion_expired` / `actor_assertion_future` | jam klien melenceng. TTL 120 dtk, toleransi maju 30 dtk. Periksa NTP |
| `401 actor_nonce_replayed` | header assertion dipakai ulang; buat nonce baru tiap panggilan (jangan cache/retry dengan header lama) |
| `401 token_*`, `403 actor_*`, `503` untuk satu orang | *Uji sambungan* pada tokennya menyebut penyebab dan langkahnya |
| `401 actor_required` | tanpa assertion dan token tak punya aktor bawaan |
| `403 actor_unknown / actor_inactive / actor_not_registered` | `uid` salah, pengguna nonaktif, atau **Akses AIRA** belum dinyalakan di Manajemen Pengguna |
| `503 agentic_disabled` | kill switch mati; nyalakan di Pengaturan > AIRA (MCP) |
| `400 actor_mixed` | satu kiriman memuat panggilan dari lebih dari satu orang; tidak ada yang dijalankan. Kirim panggilan tiap orang dalam permintaan terpisah |
| `400 one_call_only` | Admin menyalakan pengaman "Satu panggilan tool per kiriman"; tidak ada yang dijalankan. Kirim tiap `tools/call` dalam permintaan terpisah |
| `400 group_mixed` | Admin menyalakan pengaman "Chat grup hanya stok dan status dokumen", dan satu kiriman memuat identitas chat grup (`gf: true`) bersama identitas chat pribadi atau identitas yang tidak lengkap; tidak ada yang dijalankan. Kirim panggilan grup dan pribadi dalam permintaan terpisah |
| `429 token_attempts_limited` | terlalu banyak token tak dikenal dari alamat ini; periksa token di konfigurasi klien. Token yang benar tetap diterima |
| `429 rate_limited` | lebih dari batas per menit (lihat `Retry-After`); naikkan batas token bila perlu |
| `413 payload_too_large` | body > 256 KB; kecilkan argumen. Untuk berkas pakai `att_upload_link` (bagian 5) |
| `500 internal_error` pada setiap panggilan ber-assertion, padahal tokennya aktif | signing secret tersimpan tidak terbaca karena `MCP_SECRET_KEY` (atau `JWT_SECRET`) berubah; kembalikan kunci lama atau **Putar secret** (bagian 8) |
| `504` atau halaman galat proxy | batas waktu proxy lebih pendek dari 60 detik server (bagian 8); transaksinya mungkin tetap tercatat, periksa datanya sebelum mengulang |
| Tool tidak muncul di `tools/list` | level AIRA `Baca saja`, peran tak punya izin modul/capability, tool dinonaktifkan di override, di luar toolset token, atau daftarnya ringkas / toolset pilihan (pakai `cari_tool`) |
| `dokumen_tool` menjawab tool tidak ditemukan, atau panduan memuat "(tool tidak tersedia)" | tool itu dimatikan Admin atau di luar toolset token ini. Tool yang ada tetapi bukan hak orangnya tetap dijelaskan, dengan `boleh_dipakai: false` |
| `READ_TOOL_ONLY` | `baca_tool` dipakai untuk tool tulis atau kritis; panggil lewat `panggil_tool` |
| Hasil `needs_check: true` (`OUTCOME_UNCERTAIN`) | jawaban rutenya tidak sampai; transaksinya mungkin sudah tercatat, atau masih berjalan dan belum terlihat. Tunggu beberapa menit, lalu kirim lagi panggilan yang persis sama dengan `idempotencyKey` yang sama: tidak dijalankan lagi, dan hasil aslinya diberikan bila sudah ada. Bila tetap belum pasti, periksa dengan tool di `periksa_dengan`. Baru bila datanya memang belum ada, kirim dengan `sudahDicek: true` dan `idempotencyKey` baru; ini benar-benar dijalankan |
| Sebuah kolom tidak ikut kosong | `null` dan `''` dianggap tidak dikirim; pakai `kosongkan: ["dueDate"]`. Lihat `argumen_diabaikan` di jawabannya |
| Hasil `isError` "Argumen tidak valid" | enum/wajib salah; baca `dokumen_tool` |
| Agen tidak tahu urutan sebuah pekerjaan | `dokumen_tool` dengan `prosedur` (mis. `beli-barang`, `akhir-bulan`); daftarnya di skema inputnya |
| Hasil `pending_approval` padahal ingin langsung | level `Standar` (kritis dan tulis di luar draft dan langkah ringan selalu antri) atau chat grup (`gf=true`); level `Langsung` hanya bila perlu |
| `IDEMPOTENCY_KEY_REQUIRED` | Admin menyalakan pengaman "Panggilan tulis wajib membawa kunci pengulangan"; kirim `idempotencyKey` baru per transaksi, sama persis saat mengulang |
| `pending_approval` dengan `ditahan_oleh` | pengaman Admin menahan panggilan itu; `message` menyebut pengamannya dan cara melepasnya. Hanya orang yang bisa memutusnya |
| `HUMAN_ONLY` | pengaman Admin menyerahkan hal itu kepada orang di layar Entaris; sampaikan tautan di `layar` kepada pengguna, jangan mencoba tool lain |
| `AIRA_PENDING_LIMIT` | pengaman Admin: orang ini sudah punya 20 permintaan lewat AIRA yang menunggu. Tidak ada yang diajukan; sampaikan kepada pengguna dan ulangi sesudah ada yang diputus |
| `APPROVAL_OWN_CONFIRM`, `APPROVAL_HUMAN_ONLY` | permintaan ini dijalankan pengajunya sendiri di Entaris, atau hanya boleh diputus orang; `appr_approve` tidak berlaku. Beri tahu pengguna, jangan mengulang |
| `AIRA_REQUEST_HELD` | pengaman Admin menahan permintaan karena AIRA mati, token atau tool-nya dicabut, atau pengajunya dinonaktifkan atau tidak lagi boleh menulis lewat AIRA; masih bisa ditolak |
| `GROUP_LIMITED`, atau jawaban dengan `ringkasan_grup` | Admin menyalakan pengaman "Chat grup hanya stok dan status dokumen"; di chat grup harga tidak ikut dan tool lain ditolak. Minta pengguna melanjutkan di chat pribadi |
| Persetujuan gagal "Eksekusi gagal: ..." | handler menolak (stok/validasi/izin); pengajuan kembali Pending dengan `lastError`; perbaiki lalu setujui lagi atau tolak |
| `tools/list` penuh terlalu besar untuk model | pakai `X-Entaris-Tools: compact` + `cari_tool`/`panggil_tool` |

## 8. Setelan server dan jaringan

### Setelan

| Variabel | Arti | Bila kosong |
|---|---|---|
| `MCP_SECRET_KEY` | kunci enkripsi signing secret token MCP, sekaligus penanda tangan tautan unduh | memakai `JWT_SECRET` |
| `PUBLIC_BASE_URL` | alamat di depan tautan unduh berkas untuk agen (`att_download_link`, `doc_pdf_get`); harus terjangkau dari engine | memakai `APP_BASE_URL` |
| `APP_BASE_URL` | alamat aplikasi di tautan notifikasi | notifikasi tanpa tautan; tautan unduh menjadi path relatif disertai `warning` |
| `AIRA_EVENTS_URL` | alamat engine yang menerima kejadian permintaan (bagian 9); `http` atau `https`, tanpa kredensial, `?`, atau `#` | tidak ada kejadian yang dicatat atau dikirim |

Setelan panel chat (`AIRA_ENGINE_*`, `AIRA_CHAT_*`, `AIRA_CONSOLE_URL`) ada di [PANEL-CHAT.md](PANEL-CHAT.md). Daftar nama lengkap: `.env.docker.example` (Docker) dan `server/.env.example` (tanpa Docker).

Tautan unduh berlaku 5 menit dan sekali pakai. Isi `PUBLIC_BASE_URL` hanya bila engine menjangkau Entaris lewat alamat yang berbeda dari `APP_BASE_URL`. Keduanya ditulis lengkap dengan `https://` atau `http://`.

Instalasi lama: `.env.docker.example` dulu berisi `APP_BASE_URL=https://entaris.yourdomain.com`. Bila alamat contoh itu masih ada di `.env`, ganti dengan alamat aplikasi yang sebenarnya. Selama belum diganti, tautan unduh diperlakukan seperti belum diatur (path relatif disertai `warning`) dan tautan di notifikasi mengarah ke alamat yang salah.

### Menutup `/mcp` di nama publik

`/mcp` satu port dengan aplikasi. Proxy atau terowongan yang menerbitkan aplikasi ke internet **ikut menerbitkan `/mcp`**, dan pemegang token bisa memakainya dari mana saja. Tutup alamat itu di nama publik; engine memakai alamat jaringan privat.

**Sebelum menutup**, pastikan URL MCP di konfigurasi engine sudah alamat privat dan `whoami` lewat alamat itu berhasil. Engine yang masih memakai nama publik langsung terputus begitu aturan ini dipasang.

Nginx, di `server { ... }` nama publik:

```nginx
location ~* ^/mcp { return 404; }
```

Cloudflare Tunnel, di `config.yml`, **di atas** aturan umum untuk nama yang sama:

```yaml
ingress:
  - hostname: erp.perusahaan-anda.com
    path: (?i)^/mcp
    service: http_status:404
  - hostname: erp.perusahaan-anda.com
    service: http://localhost:3001
  - service: http_status:404
```

- Aturannya harus mengabaikan huruf besar-kecil (`~*`, `(?i)`): Entaris juga menjawab `/MCP`.
- Jangan menambah `(/|$)` atau `$` di belakang `^/mcp`: Entaris juga menjawab tulisan seperti `/mcp\#`, yang lolos dari aturan yang lebih sempit. Tidak ada halaman Entaris yang alamatnya berawalan `/mcp`.
- `cloudflared tunnel --url ...` tidak bisa menutup satu alamat; pakai `config.yml` atau aturan yang sama di dasbor terowongan.
- Yang ditutup hanya `/mcp`. `/api/files/dl/...` tetap harus terjangkau dari engine lewat alamat di tautan unduh.
- `docker-compose.yml` hanya membuka port di `127.0.0.1`. Engine di mesin lain butuh nama privat sendiri di proxy (jaringan kantor atau VPN), tanpa aturan penutup ini.
- Layar Entaris, termasuk Persetujuan, tidak memanggil `/mcp`, jadi tidak terpengaruh.

Periksa dari luar jaringan kantor. Ketiganya harus `404`; `200` atau `401` berarti Entaris masih menjawab:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://erp.perusahaan-anda.com/mcp/health
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://erp.perusahaan-anda.com/MCP
curl -s -o /dev/null -w '%{http_code}\n' -X POST --request-target '/mcp\#' https://erp.perusahaan-anda.com/
```

### Batas waktu

Server memberi satu tool paling lama 60 detik. Urutan yang benar: server (60) < klien (>= 90) < proxy (120). Batas bawaan Nginx juga 60 detik, jadi naikkan di setiap `location` yang meneruskan ke Entaris, termasuk nama yang dipakai orang karena tombol **Setuju** menjalankan tool yang sama:

```nginx
proxy_read_timeout 120s;
proxy_send_timeout 120s;
```

Bila sambungan putus sebelum server menjawab, transaksinya mungkin tetap tercatat. Periksa datanya sebelum mengulang.

### Mencadangkan `MCP_SECRET_KEY`

- Backup database tidak memuat kunci ini. Simpan salinannya di pengelola rahasia, terpisah dari berkas backup.
- Bila kuncinya hilang atau backup dipulihkan di server dengan kunci lain, signing secret yang tersimpan tidak terbaca dan setiap panggilan ber-assertion dijawab `500 internal_error`. Kembalikan kunci lama, atau tekan **Putar secret** pada setiap token dan pasang secret barunya di engine.
- Mengisi kunci ini untuk pertama kali **ketika token sudah ada** sama dengan mengganti kunci. Pilih salah satu:
  1. isi dengan nilai `JWT_SECRET` yang sekarang: semua token tetap jalan, dan sesudahnya `JWT_SECRET` boleh diganti sendiri;
  2. isi dengan nilai acak baru, lalu **Putar secret** pada setiap token.

### Mengganti token

- **Terjadwal, tanpa jeda:** buat token baru dengan aktor bawaan, batas panggilan, dan masa berlaku yang sama; pasang token **dan** signing secret barunya di engine; uji dengan `whoami`; lalu **Cabut** token lama.
- **Bocor:** **Cabut** dulu, baru buat penggantinya. Buka *Persetujuan*: permintaan yang sudah antre dari token itu tetap bisa disetujui, jadi tolak yang tidak dikenal. Periksa juga *Riwayat panggilan* token itu.
- **Hanya signing secret:** **Putar secret**. Secret lama berhenti seketika, jadi siapkan engine untuk langsung diganti.
- Lakukan saat agen tidak sedang mengerjakan transaksi. Jangan mengulang transaksi lama lewat token baru sebelum memeriksa datanya.

## 9. Kejadian permintaan (opsional)

Tanpa bagian ini engine harus memanggil `appr_request_get` berulang kali untuk tahu nasib permintaan yang menunggu. Bila `AIRA_EVENTS_URL` dan `AIRA_ENGINE_TURN_SECRET` terisi, Entaris memberi tahu engine setiap kali permintaan yang diajukan lewat engine berubah. Salah satunya kosong: tidak ada yang dicatat atau dikirim. Keadaannya ada di *Pengaturan > AIRA (MCP) > Pemantauan AIRA*.

### Bentuk

`POST` ke `AIRA_EVENTS_URL`, `Content-Type: application/json`:

```json
{"v":1,"id":"<uuid kejadian>","jenis":"permintaan.disetujui","requestId":"<approvalId>","waktu":"2026-12-24T03:00:00.000Z"}
```

| `jenis` | Arti |
|---|---|
| `permintaan.disetujui` | disetujui. Permintaan AIRA bisa saja baru diteruskan ke persetujuan dokumennya |
| `permintaan.ditolak` | ditolak, atau dikembalikan untuk direvisi |
| `permintaan.gagal` | dijalankan tetapi ditolak, atau Perlu Cek dijawab "belum tercatat": tidak ada yang tercatat dan permintaannya menunggu lagi |
| `permintaan.perlu_cek` | hasilnya belum pasti; orang memeriksanya di Entaris |
| `permintaan.kedaluwarsa` | tidak diputus sampai `berlaku_sampai`, jadi ditutup |
| `permintaan.diganti` | ditutup karena diganti pengajuan baru |

Isinya tidak memuat nama, nominal, atau nama tool. Permintaan yang ditarik pengajunya sendiri tanpa pengganti tidak dikirim. Begitu juga permintaan yang dibuat dari layar Entaris dan dari token "Satu orang".

### Kewajiban engine

1. **Periksa tanda tangannya** sebelum membaca isinya. `X-Entaris-Event-Signature` = hex `HMAC-SHA256(K, "<X-Entaris-Event-Time>.<badan persis>")` dengan `K = HMAC-SHA256(AIRA_ENGINE_TURN_SECRET, "aira-events-v1")`.
2. **Tolak kiriman yang waktunya berbeda lebih dari 5 menit** dari jam engine. `X-Entaris-Event-Time` (epoch detik) adalah waktu percobaan ini, bukan waktu kejadian, jadi kejadian yang lama tertunda tetap lolos.
3. **Buang `id` yang sudah pernah diterima.** Kejadian yang sama bisa datang dua kali.
4. **Kejadian hanya pemicu.** Panggil `appr_request_get` sebagai orang yang mengajukan, lalu bertindak atau menjawab menurut statusnya sekarang, bukan menurut `jenis`.
5. **Jawab `2xx` dalam 10 detik**, sesudah kejadiannya tersimpan di engine. Kerjakan sisanya sesudah menjawab. Isi jawaban tidak dibaca dan pengalihan tidak diikuti.

Jawaban lain, atau tidak ada jawaban, dicoba lagi sesudah 1, 5, 15, dan 60 menit, lalu tiap 6 jam sampai 3 hari; sesudah itu kejadiannya dinyatakan gagal. Kejadian satu permintaan selalu dikirim berurutan. Yang masih menunggu dibuang bila Admin memulihkan backup atau mereset data, jadi engine tetap perlu memeriksa sendiri permintaan yang lama tidak berkabar.

```python
import hashlib, hmac, time


def valid_event(turn_secret: str, headers: dict, body: bytes) -> bool:
    """body = badan mentah, sebelum di-parse."""
    sent_at = headers.get("X-Entaris-Event-Time", "")
    if not sent_at.isdigit() or abs(time.time() - int(sent_at)) > 300:
        return False
    key = hmac.new(turn_secret.encode(), b"aira-events-v1", hashlib.sha256).digest()
    expected = hmac.new(key, sent_at.encode() + b"." + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers.get("X-Entaris-Event-Signature", ""))
```
