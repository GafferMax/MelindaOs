# Menyambungkan Atlas (ChatGPT) ke MCP MelindaOS

Atlas masuk lewat OAuth, bukan token. ChatGPT tidak bisa mengirim token Bearer statis untuk MCP kustom, jadi pola Grokbot dan Activepieces tidak berlaku. Tidak ada setting baru di Vercel: Atlas memakai `MELINDAOS_MCP_OAUTH_SECRET` yang sama dengan connector Claude.

## Cakupan

- Profil **`atlas`**, baca saja, 11 tool: `agent_overview`, `daftar_dokumen`, `cari_dokumen`, `baca_dokumen`, `baca_jadwal`, `baca_jadwal_struktural`, `baca_task_vault`, `baca_tugas`, `baca_morning_brief`, `baca_warta`, `baca_medify` (semua bagian agregat, termasuk keuangan).
- Tidak ada tool tulis, termasuk usulan. Tidak ada `baca_handover`, `baca_roster`, `baca_insiden`, dan dokumen `L5_CLINICAL_ONLY` tidak terlihat.
- Di log dan audit, kredensialnya `chatgpt-oauth`.
- Profil ditentukan oleh alamat callback (`chatgpt.com`), bukan oleh nama yang dikirim aplikasi.

## Memasang di ChatGPT

1. Buka `https://chatgpt.com/plugins` di browser, tekan tombol tambah, pilih **Add custom MCP server**. Bila pilihan itu tidak ada, paket atau pengaturan workspace belum mengizinkannya.
2. Nama: `MelindaOS`. Server URL: `https://melindaos.app/api/mcp`. Authentication: **OAuth**. Client ID dan Secret dikosongkan.
3. Centang pernyataan risiko, lalu **Create as a plugin** dan pasang.
4. Halaman MelindaOS terbuka dengan judul "Izinkan ChatGPT (Atlas) membaca MelindaOS?". Bila belum masuk sebagai Direktur, masuk di tab baru, kembali, lalu pilih **Izinkan**.
5. Uji di chat baru: `@MelindaOS jalankan agent_overview`. Jawabannya harus menyebut agent `atlas`.

## Masa berlaku dan pencabutan

- Akses diperbarui sendiri selama dipakai. Bila tidak dipakai lebih dari 24 jam, ChatGPT meminta persetujuan lagi.
- Memutus Atlas saja: hapus plugin di ChatGPT. Token yang tersisa habis paling lama 24 jam.
- Memutus seketika dari sisi server: ganti `MELINDAOS_MCP_OAUTH_SECRET` lalu deploy ulang. Ini juga memutus connector Claude.

## Alamat callback yang diterima

`https://chatgpt.com/connector_platform_oauth_redirect` dan `https://chatgpt.com/connector/oauth/<id>`, sesuai [dokumentasi OpenAI](https://developers.openai.com/plugins/build/auth).
