# Menyambungkan MCP MelindaOS ke claude.ai (OAuth)

`/api/mcp` bisa dipasang sebagai **custom connector** di claude.ai, Claude Desktop, dan aplikasi Claude di ponsel. Claude masuk lewat OAuth 2.1: Direktur menyetujui sekali di halaman persetujuan MelindaOS, lalu Claude memakai token yang diperbarui sendiri.

Kode ada di `dashboard/lib/mcp/oauth.ts`. Token statis Bearer yang sudah ada (`MELINDAOS_MCP_AGENT_TOKENS`, token lama) tetap berjalan seperti sebelumnya.

## Apa yang didapat Claude

- Profil **`claude-oauth`**, baca saja: `agent_overview`, `daftar_dokumen`, `cari_dokumen`, `baca_dokumen`, `baca_task_vault`, `baca_morning_brief`, `baca_warta`, `baca_medify`.
- Tidak ada tool tulis dan tidak ada tool klinis (`baca_handover`, `baca_roster`, `baca_insiden`), siapa pun yang menyetujui.
- Diperlakukan sebagai pemanggil token: dokumen `L5_CLINICAL_ONLY` tidak terlihat.
- Di log dan audit, profil dan kredensialnya bernama `claude-oauth`. Profil `claude-oauth` tidak ada di `EXTERNAL_AGENT_IDS`, sehingga `MELINDAOS_MCP_AGENT_TOKENS` menolaknya.

## Yang perlu disiapkan di Vercel (sekali)

1. Pastikan mode terlindung sudah aktif seperti sekarang: `MELINDAOS_DIRECTOR_STORE=supabase`, `MELINDAOS_APP_ORIGIN`, `MELINDAOS_REVIEWER_ID`, `MELINDAOS_REVIEWER_PASSCODE_HASH`, `MELINDAOS_SUPABASE_URL`, `MELINDAOS_SUPABASE_SECRET_KEY`.
2. Buat nilai acak minimal 32 karakter di komputer sendiri:
   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```
3. Simpan sebagai `MELINDAOS_MCP_OAUTH_SECRET` di Environment Variables proyek Vercel (Production). Jangan simpan di git, chat, atau prompt.
4. Deploy ulang. Tanpa variabel ini OAuth tetap mati dan `/api/mcp` berperilaku seperti sebelumnya.

Tidak ada migrasi database. Kode sekali pakai dan refresh token memakai perintah `rate_limit` yang sudah ada.

## Memasang di claude.ai

1. Buka Settings > Connectors > Add custom connector.
2. Isi URL: `https://<domain MELINDAOS_APP_ORIGIN>/api/mcp`. Kolom OAuth Client ID dan Secret dikosongkan, karena Claude mendaftar sendiri.
3. Claude membuka halaman persetujuan MelindaOS. Kalau belum masuk sebagai Direktur, masuk dulu di tab baru, kembali ke halaman itu, lalu pilih **Izinkan**.

## Masa berlaku dan pencabutan

- Access token berlaku 1 jam, refresh token 24 jam, dan setiap refresh token hanya bisa dipakai sekali. Jika connector tidak dipakai lebih dari sehari, Claude meminta persetujuan lagi. Batas 24 jam ini mengikuti umur bucket `rate_limit` (dihapus setelah satu hari), supaya refresh token lama tidak bisa dipakai ulang.
- Mencabut semua akses: ganti `MELINDAOS_MCP_OAUTH_SECRET` lalu deploy ulang. Mengganti passcode Direktur juga mengakhiri semua akses.

## Cara kerjanya

| Langkah | Alamat |
|---|---|
| Tantangan 401 dari `/api/mcp` | `WWW-Authenticate: Bearer resource_metadata=".../api/oauth/protected-resource"` |
| Metadata resource (RFC 9728) | `/api/oauth/protected-resource`, juga `/.well-known/oauth-protected-resource` |
| Metadata server (RFC 8414) | `/api/oauth/server-metadata`, juga `/.well-known/oauth-authorization-server` |
| Pendaftaran klien (RFC 7591) | `POST /api/oauth/register`, hanya callback `https://claude.ai/api/mcp/auth_callback` atau loopback `http://localhost:<port>/callback` atau `http://127.0.0.1:<port>/callback` |
| Persetujuan | `GET /api/oauth/authorize` (halaman), `POST /api/oauth/authorize` (sesi Direktur + form dari origin yang sama) |
| Token | `POST /api/oauth/token`, `authorization_code` dengan PKCE S256 dan `refresh_token` |

Klien, kode, dan token ditandatangani HMAC dengan `MELINDAOS_MCP_OAUTH_SECRET`. Semuanya terikat pada versi passcode Direktur yang berlaku.
