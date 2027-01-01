# Menyambungkan Melinda (layanan pelanggan) ke MCP MelindaOS

Melinda adalah agent yang menjawab pasien dan masyarakat, berjalan sebagai agen di ElevenLabs. Identitasnya di MCP adalah `melinda`. Anggap semua yang bisa dibacanya sebagai informasi yang sudah terbit.

## Cakupan

- Tiga tool baca: `daftar_dokumen`, `cari_dokumen`, `baca_dokumen`.
- Hanya 19 dokumen pada `PUBLIC_KNOWLEDGE_FILES` di `dashboard/lib/mcp/agents.ts`. Dokumen lain dijawab seolah tidak ada.
- Tidak ada data pasien, tugas, jadwal direksi, Medify, tarif, kepegawaian, maupun tool tulis.
- Daftar berisi nama berkas, bukan folder, sehingga dokumen baru tidak ikut terbuka sendiri.

## Dokumen yang sengaja tidak dibuka

Yang dibuka untuk pertanyaan publik: tiga berkas jadwal di `01_HOSPITAL/schedules`, dan `website-knowledge-base-2026-07-10` (alamat serta kontak yang sudah terbit). Jadwal pada berkas itu bukan jadwal live; sampaikan agar dikonfirmasi ke petugas.

| Dokumen | Alasan |
|---|---|
| `approved-static` | Berstatus draf, dan email serta kode posnya berbeda dari situs. |
| `pedoman-hpk` | Memuat prosedur keamanan internal. Jam besuk ada di sini, jadi perlu dipindah ke sumber publik. |
| `fktp-referral-pathways-and-emergency` | Menjanjikan klaim BPJS "dijamin 100%" dan memuat ambang klinis. |
| `janji-layanan-jkn-dan-wta`, `hfis-dan-bridging`, `format-surat-kontrol`, `sisrute`, `fktp-partnership` | Prosedur internal atau draf. |

Menambah dokumen: minta persetujuan Direktur, tambahkan path huruf kecil ke `PUBLIC_KNOWLEDGE_FILES`, lalu rilis.

## Memasang

1. Buat token: `node dashboard/scripts/mcp-agent-token.mjs melinda --out <berkas di luar repo>`.
2. Project Vercel `melindaos`: isi `MELINDAOS_MCP_MELINDA_TOKEN_HASH` dengan hash, lalu deploy ulang. Jangan mengisi ulang `MELINDAOS_MCP_AGENT_TOKENS`.
3. ElevenLabs, [halaman integrasi](https://elevenlabs.io/app/agents/integrations), **Add Custom MCP Server**:
   - Server URL `https://melindaos.app/api/mcp`. Bila ada pilihan jenis server, pilih Streamable HTTP.
   - HTTP Headers: nama `Authorization`, nilai `Bearer <token>`. Dokumentasi ElevenLabs tidak menyebut apakah kolom Secret Token menambah kata `Bearer` sendiri, jadi kolom itu dikosongkan.
   - Persetujuan tool: **No Approval**. Ketiga tool hanya membaca, dan mode lain menunggu izin di tengah percakapan.
4. Pasang integrasi itu pada agen Melinda.
5. Uji: tanyakan layanan kepada Melinda. Log runtime `melindaos` harus memuat `mcp_auth_ok` dengan credential `melinda`.

Hash yang salah atau kembar dicatat sebagai `mcp_melinda_hash_ignored` dan hanya mengunci Melinda.

## Batas

- Semua percakapan memakai satu token, jadi berbagi batas 60 permintaan per menit, termasuk permintaan pembuka sambungan.
- Jam besuk tidak tersedia lewat MCP ini. Isi di Knowledge Base agen ElevenLabs dari sumber yang sudah disetujui.
- Alamat dan jadwal dokter yang sudah terbit dibaca dari Website Knowledge Base dan berkas `01_HOSPITAL/schedules`. Jadwal itu referensi, bukan slot live.
- Janji temu, cek kepesertaan, dan keluhan belum tersedia karena sistem di belakangnya belum ada.

Sumber ElevenLabs: [Model Context Protocol](https://elevenlabs.io/docs/eleven-agents/customization/tools/mcp), dibaca 2027-01-01.

## Memutus seketika

Hapus `MELINDAOS_MCP_MELINDA_TOKEN_HASH` di project `melindaos`, lalu deploy ulang.
