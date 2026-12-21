# Register penomoran dokumen Studio [RSIA]

Disusun 21 Desember 2026 dari Pedoman Tata Naskah RSIA Melinda (lampiran SK 018/SK/RSIA-M/V/2022) dan dari inventaris semua nomor yang ditemukan di MelindaOS: basis pengetahuan, berkas kredensial, bukti operasional, dan alat pembuat dokumen. Ada 359 nomor unik. Temuan inventaris dan daftar lengkapnya disimpan di dokumen operasional internal (sumber `inventaris-nomor-melindaos-2026-12-21` pada `source_ids`).

## Aturan yang dipasang

1. **Keputusan Direktur** memakai format `{seq}/SK/RSIA-M/{bulan Romawi}/{tahun}` dengan tiga digit, mengikuti Bab II pedoman. Penghitungnya khusus SK dan kembali ke 001 pada dokumen pertama setiap tahun. Studio mulai memberi nomor pada **1 Januari 2027** dari 001. Penghitung bersama 2026 (`00NNN/.../RSIAM`) ditutup pada 31 Desember 2026 dan tidak dilanjutkan oleh Studio. SK yang masih terbit di sisa 2026 diberi nomor manual oleh Sekretariat. Studio menolak tanggal penetapan pada tahun yang sudah ditutup.
2. **SPO** memakai format `{seq}/{kode unit}/SPO/RSIA-M`, dengan penghitung per unit dan tanpa reset. Nomor berikutnya diambil dari nomor tertinggi di inventaris. Seri baru aktif (`reconciled = true`) setelah kepala unit memastikan tidak ada nomor yang lebih tinggi di arsip kertas.
3. **Formulir, instrumen monitoring, dan materi** memakai seri formulir unit, `{seq}/{kode unit}/F/RSIA-M`. Pedoman tidak mengatur materi dan monitoring, jadi keduanya dimasukkan ke seri formulir (*asumsi, perlu ditetapkan Direktur*).
4. **Kode unit** diambil dari tabel kodefikasi pedoman (`dashboard/data/studio/unit-codes.json`). Dokumen dengan unit di luar tabel tidak diberi nomor sampai Direktur menetapkan kodenya, atau sampai dokumen mengisi `numberingUnit`. Paket Identifikasi Pasien memakai kode **KMKP** (Komite Mutu dan Keselamatan Pasien, ditetapkan Direktur 21 Desember 2026) lewat `numberingUnit`, sehingga nomornya mulai `001/KMKP/SPO/RSIA-M` dan `001/KMKP/F/RSIA-M`. Kode KMKP belum pernah dipakai di inventaris.
5. **Pedoman, Program, Instruksi, Surat Edaran, dan surat lain** belum dinomori Studio. Semuanya tetap dinomori Sekretariat sesuai pedoman.

## Mengisi register di database (sesudah migrasi `202612210001`)

Jalankan di Supabase SQL Editor oleh administrator, setelah Direktur menyetujui:

```sql
insert into melinda_private.studio_number_series(id, format, next_sequence, authority, source_ids, reconciled, pad, reset_yearly, sequence_year)
values ('sk', '{seq}/SK/RSIA-M/{month}/{year}', 1, 'director', '["SOP-OPS-PEDOMAN-TATA-NASKAH-58-HOSPITAL-SOP","inventaris-nomor-melindaos-2026-12-21"]', true, 3, true, 2027)
on conflict (id) do nothing;

insert into melinda_private.studio_number_series(id, format, next_sequence, authority, source_ids, reconciled, pad, reset_yearly, sequence_year)
values
  ('spo:KMKP', '{seq}/KMKP/SPO/RSIA-M', 1, 'director', '["SOP-OPS-PEDOMAN-TATA-NASKAH-58-HOSPITAL-SOP","keputusan-direktur-2026-12-21-kode-kmkp"]', true, 3, false, null),
  ('f:KMKP', '{seq}/KMKP/F/RSIA-M', 1, 'director', '["SOP-OPS-PEDOMAN-TATA-NASKAH-58-HOSPITAL-SOP","keputusan-direktur-2026-12-21-kode-kmkp"]', true, 3, false, null)
on conflict (id) do nothing;
```

Seri SPO dan formulir per unit ditambahkan dengan pola yang sama: `id = 'spo:<KODE>'` atau `'f:<KODE>'`, `reset_yearly = false`, `sequence_year = null`, dan `next_sequence` = nomor tertinggi yang sudah dikonfirmasi unit + 1. Baris lama per jenis (`spo`, `form`, `materi`, `monitoring`) tidak dipakai lagi oleh Studio.
