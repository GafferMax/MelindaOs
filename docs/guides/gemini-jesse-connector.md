# Menyambungkan Jesse (Gemini Enterprise, edisi Business) ke MCP MelindaOS

Jesse masuk lewat OAuth. Gemini tidak menerima token Bearer statis dan tidak bisa mendaftarkan diri sendiri, jadi server menyediakan satu klien tetap, `melindaos-jesse`, dengan client secret.

## Cakupan

- Profil **`jesse`**, 18 tool: semua baca nonklinis, semua bagian agregat `baca_medify`, dan semua tool tulis.
- Setiap tool tulis hanya mengirim usulan. Perubahan berjalan setelah Direktur menyetujuinya di `/director-review` dalam 4 jam.
- Tidak ada `baca_handover`, `baca_roster`, `baca_insiden`, dan dokumen `L5_CLINICAL_ONLY` tidak terlihat.
- Di log dan audit, kredensialnya `gemini-oauth`.

## Setting server

`MELINDAOS_MCP_JESSE_CLIENT_SECRET_HASH` di Vercel (Production): SHA-256 hex dari client secret. Butuh `MELINDAOS_MCP_OAUTH_SECRET` yang sudah ada. Deploy ulang setelah mengisinya.

## Isian di Gemini

Masuk ke `business.gemini.google` sebagai administrator tim: **Settings & help**, pilih tim, **Manage team**, **Connected apps**, **Add MCP Server**.

| Kolom | Isi |
|---|---|
| Server URL | `https://melindaos.app/api/mcp` |
| Name | `MelindaOS` |
| Authentication settings | OAuth 2.0 |
| Authorization URL | `https://melindaos.app/api/oauth/authorize` |
| Token URL | `https://melindaos.app/api/oauth/token` |
| Client ID | `melindaos-jesse` |
| Client Secret | secret yang hash-nya dipasang di Vercel |
| Scopes | `mcp:agent` |

Authorization URL Parameters dikosongkan. PKCE dan HTTP Basic Authentication boleh aktif atau tidak. Pilih **Verify Auth**, lalu **Izinkan** di halaman MelindaOS, kemudian aktifkan koneksinya karena bawaannya nonaktif.

Sumber: [bantuan Gemini Enterprise Business edition](https://support.google.com/g/answer/17106276?hl=en). Fitur ini berstatus Pre-GA.

## Masa berlaku dan pencabutan

- Akses diperbarui sendiri. Bila tidak dipakai lebih dari 30 hari, Gemini meminta persetujuan lagi.
- Memutus Jesse saja: hapus atau ganti `MELINDAOS_MCP_JESSE_CLIENT_SECRET_HASH`, lalu deploy ulang.
- Mengganti passcode Direktur juga memutus Jesse, bersama connector Claude dan ChatGPT.
