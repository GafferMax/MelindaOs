# Inventaris penomoran dokumen RSIA, 21 Desember 2026 [RSIA]

Dasar aturan di `docs/guides/studio-numbering.md`. Daftar lengkap (`inventaris-nomor-melindaos-2026-12-21.csv`) disimpan di berkas proyek Direktur, bukan di repositori, karena kebijakan repositori melarang ekspor data tabel. Kolom `status_bukti` membedakan nomor yang tercatat di sumber RS dari nomor pada draf atau keluaran alat. Kolom itu hasil klasifikasi otomatis berdasarkan lokasi berkas, bukan hasil pemeriksaan arsip.

## Temuan inventaris

| Jenis | Format yang ditemukan | Keterangan |
| --- | --- | --- |
| Keputusan Direktur 2018–2023 | `NNN/SK/RSIA-M/{bulan}/{tahun}`, sebagian `RSIAM` | Sesuai Bab II pedoman. Nomor 2022 tidak urut menurut tanggal (125–178 terbit Maret, 010–041 dan 251 terbit Mei). Nomor 2023 mulai lagi dari angka kecil, sehingga diduga direset setiap tahun (*unverified*). |
| Naskah Direktur 2026 | `00NNN/{jenis}/RSIAM/{bulan}/2026` | Satu penghitung lima digit dipakai bersama untuk semua jenis: SK, Memo Internal, Surat Keterangan, Surat Pernyataan, PKS, dan Adendum. Nomor tertinggi yang tercatat berlaku adalah 00163 (SK Tim Percepatan Izin Operasional, 11 November 2026). Nomor 00150–00159 masih draf. Cara ini menyimpang dari pedoman, yang menghitung nomor per jenis. |
| Draf kredensial Okt–Nov 2026 | `NNN/SK-DIR/RSIA-M/X/2026`, `SPO-OBG`, `SPO-ANAK`, `FORM-CP`, dan lain-lain | Dihasilkan oleh alat pembuat dokumen, belum menjadi nomor register. Draf ini merujuk "Keputusan Direktur Nomor 001/SK-DIR/RSIA-M/X/2026 tentang Tata Naskah Dinas", tetapi naskah itu tidak ditemukan di MelindaOS (*unverified*). |
| SPO | `NNN/{kode unit}/SPO/RSIA-M` | Sesuai Bab II pedoman. Setiap unit punya penghitung sendiri, tanpa tahun. Nomor tertinggi per unit: PONEK 104, URMIK 090, UBS 052, HPK 024, AP 014, PKBRS 008, Lab 001. Kode HPK, AP, PP, AKP, dan PKBRS adalah kode bab akreditasi yang tidak ada di tabel kode unit pedoman. |
| Formulir | tidak ada nomor asli | Pedoman Bab IV memakai kode `F`. |

## Sumber

- `knowledge/01_HOSPITAL/hospital_sop/kb-operasional-pedoman-tata-naskah-58-hospital-sop.md` (Bab II B.1, Bab II B.1 angka 9, Bab IV C)
- `knowledge/01_HOSPITAL/governance/kb-manajemen-struktur-organisasi-rs.md` (00116/SK/RSIAM/IX/2026)
- `docs/operations/ssot/operational-evidence/hospital_operational_permit/` (00163/SK/RSIAM/XI/2026) dan `Bufferstock_finance/` (00162/MI/DIR/RSIAM/XI/2026)
