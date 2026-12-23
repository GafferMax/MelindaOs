import type { StructuralRoleId } from "../work-schedule/baseline-schedule";
import type { VaultTaskStatus } from "../work-schedule/task-vault";

export const MCP_LOGO_URL = "https://melindaos.app/brand/melindaos-logo.png";
export const MCP_ICONS = [
  { src: "https://melindaos.app/brand/melindaos-logo.png", mimeType: "image/png", sizes: ["512x512"] },
  { src: "https://melindaos.app/branding/rsia-melinda-logo-official.png", mimeType: "image/png", sizes: ["512x512"] },
] as const;

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
};

export const STRUCTURAL_ROLE_IDS: readonly StructuralRoleId[] = [
  "direktur",
  "wadir_ops",
  "wadir_keu_sdm",
  "kabag_pelayanan",
  "kabag_umum",
  "kabag_penunjang",
  "kepala_sdm",
  "kepala_keuangan",
];

export const VAULT_STATUS_VALUES: readonly VaultTaskStatus[] = [
  "selesai",
  "berjalan",
  "pending_pihak_ketiga",
  "butuh_keputusan_direktur",
  "menunggu_verifikasi_novia",
];

export const TASK_FILTERS = ["semua", "menunggu", "lewat_tenggat"] as const;

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/;
const REQUEST_ID_SCHEMA = {
  type: "string",
  pattern: REQUEST_ID_PATTERN.source,
  description: "Id permintaan pilihan pemanggil, dipakai ulang saat retry. Wajib untuk token; id sama dengan isi berbeda ditolak.",
};
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPROVAL_ID_SCHEMA = {
  type: "string",
  description: "Id persetujuan Direktur dari jawaban approval_required. Kirim ulang dengan argumen yang sama persis.",
};

const CLOCK_SCHEMA = { type: "string", pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$", description: "Jam WIB 24 jam, HH:MM." };
const SCHEDULE_ITEM_SCHEMA = {
  type: "object",
  properties: {
    start: CLOCK_SCHEMA,
    end: { ...CLOCK_SCHEMA, type: ["string", "null"] },
    title: { type: "string", minLength: 1, maxLength: 200 },
    place: { type: ["string", "null"], maxLength: 120 },
    pic: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 60 } },
    topic: { type: ["string", "null"], maxLength: 300 },
    id: { description: "Dari baca_jadwal; diabaikan." },
    date: { type: "string", description: "Dari baca_jadwal; harus sama dengan tanggal kiriman." },
    position: { description: "Dari baca_jadwal; diabaikan." },
    producer: { description: "Dari baca_jadwal; diabaikan." },
    createdAt: { description: "Dari baca_jadwal; diabaikan." },
    taskIds: { description: "Dari baca_jadwal; diabaikan. Butir yang terhubung tugas selalu dipertahankan apa adanya." },
  },
  required: ["start", "title"],
  additionalProperties: false,
};

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "agent_overview",
    description: "Ringkasan MelindaOS MCP: identitas agent pemanggil, tool yang diizinkan untuknya, dan status validasi knowledge.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "daftar_dokumen",
    description: "Daftar metadata dokumen knowledge MelindaOS (filter category A/B/C, domain, department, q, limit, offset).",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: ["A", "B", "C"] },
        domain: { type: "string" },
        department: { type: "string" },
        q: { type: "string" },
        limit: { type: "number" },
        offset: { type: "number" },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "cari_dokumen",
    description: "Cari dokumen dan potongan paragraf (chunk) di seluruh basis pengetahuan MelindaOS.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "baca_dokumen",
    description: "Baca isi lengkap dan metadata satu dokumen knowledge berdasarkan path atau doc_id.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "usulkan_edit_dokumen",
    description:
      "Usulkan perubahan isi satu dokumen knowledge (path dari cari_dokumen/baca_dokumen). Tidak mengubah apa pun langsung: usulan menunggu persetujuan Direktur, lalu diterapkan ke repo lewat pull request.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, maxLength: 150 },
        bagian: { type: "string", maxLength: 200, description: "Judul bagian yang diubah, persis seperti di baca_dokumen. Kosongkan bila seluruh dokumen." },
        teks_usulan: { type: "string", minLength: 1, maxLength: 20000, description: "Teks baru untuk bagian itu, dalam Markdown." },
        alasan: { type: "string", minLength: 1, maxLength: 500 },
        request_id: REQUEST_ID_SCHEMA,
        approval_id: APPROVAL_ID_SCHEMA,
      },
      required: ["path", "teks_usulan", "alasan", "request_id"],
      additionalProperties: false,
    },
  },
  {
    name: "baca_jadwal",
    description: "Baca jadwal Direktur dan kesiapan rapat Executive Office untuk satu tanggal (YYYY-MM-DD).",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "simpan_jadwal",
    description:
      "Ganti daftar jadwal Direktur yang tampil di dashboard untuk satu tanggal. Kirim daftar lengkap hari itu (1–40 butir), " +
      "bukan hanya yang berubah: butir yang tidak dikirim terhapus. Cara paling aman: baca_jadwal tanggal itu, ubah butirnya, " +
      "kirim balik semua butir apa adanya (kolom id, position, producer, createdAt dan taskIds boleh ikut dan diabaikan). " +
      "Butir yang terhubung tugas (taskIds tidak kosong) selalu dipertahankan; jangan ubah jam mulai atau judulnya, karena itu menambah butir baru.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Tanggal jadwal, YYYY-MM-DD." },
        items: { type: "array", minItems: 1, maxItems: 40, items: SCHEDULE_ITEM_SCHEMA },
        request_id: REQUEST_ID_SCHEMA,
        approval_id: APPROVAL_ID_SCHEMA,
      },
      required: ["date", "items"],
      additionalProperties: false,
    },
  },
  {
    name: "baca_jadwal_struktural",
    description: "Baca jadwal kerja baseline lintas 8 jabatan struktural lengkap dengan injeksi bahan masalah Task Vault.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string" },
        role: { type: "string", enum: [...STRUCTURAL_ROLE_IDS] },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "baca_task_vault",
    description: "Baca daftar lengkap Task Vault (Action Register & Master Log) dengan filter domain, status, atau prioritas.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string" },
        status: { type: "string", enum: [...VAULT_STATUS_VALUES] },
        priority: { type: "string", enum: ["P0", "P1", "P2"] },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "ubah_status_tugas",
    description: "Perbarui status tugas Task Vault ke buku besar Arahan Direktur (Rule #39 berlaku: selesai dari agent menjadi menunggu_verifikasi_novia). bypass_rule39 hanya berlaku pada sesi Direktur yang login; dari token agent diabaikan.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        status: { type: "string", enum: [...VAULT_STATUS_VALUES] },
        pihak_ketiga: { type: "string" },
        catatan: { type: "string" },
        bypass_rule39: { type: "boolean" },
        request_id: REQUEST_ID_SCHEMA,
        approval_id: APPROVAL_ID_SCHEMA,
      },
      required: ["task_id", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "baca_tugas",
    description: "Baca daftar tugas/arahan Direktur di papan tugas (filter: semua, menunggu, lewat_tenggat).",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", enum: [...TASK_FILTERS] },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "buat_arahan",
    description: "Catat arahan Direktur baru ke buku besar (melinda_director_instructions).",
    inputSchema: {
      type: "object",
      properties: {
        reportDate: { type: "string" },
        section: { type: "string", enum: ["priorities", "followUps", "decisions", "umum"] },
        itemId: { type: "string" },
        itemTitle: { type: "string" },
        urgent: { type: "boolean" },
        action: { type: "string", enum: ["approve", "request_update", "assign", "escalate", "defer", "done"] },
        deadline: { type: "string" },
        pic: { type: "array", items: { type: "string" } },
        note: { type: "string" },
        request_id: REQUEST_ID_SCHEMA,
        approval_id: APPROVAL_ID_SCHEMA,
      },
      required: ["itemTitle", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "baca_morning_brief",
    description: "Baca Management Morning Brief terbaru untuk tanggal tertentu (YYYY-MM-DD).",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "terbitkan_morning_brief",
    description: "Susun otomatis dan/atau terbitkan Management Morning Brief ke penyimpanan.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string" },
        brief: { type: "object" },
        request_id: REQUEST_ID_SCHEMA,
        approval_id: APPROVAL_ID_SCHEMA,
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "baca_warta",
    description: "Baca edisi Warta & Regulasi (/berita) untuk tanggal tertentu (YYYY-MM-DD).",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "terbitkan_warta",
    description: "Susun otomatis dan/atau terbitkan edisi Warta & Regulasi (/berita) ke penyimpanan.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string" },
        edition: { type: "object" },
        request_id: REQUEST_ID_SCHEMA,
        approval_id: APPROVAL_ID_SCHEMA,
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "baca_medify",
    description: "Baca angka agregat Medify SIMRS: sensus bed, BOR, kunjungan rawat jalan dan IGD (tanpa identitas pasien).",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "baca_handover",
    description: "Baca serah terima klinis (SBAR) yang diisi Direktur atau dokter. Memuat identitas pasien; pembacaan dicatat di jejak audit. Tanpa tanggal: 7 hari terakhir; rentang maksimal 31 hari.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" }, from: { type: "string" }, to: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "baca_roster",
    description: "Baca roster jaga per tanggal dan shift yang diisi Direktur atau dokter. Pembacaan dicatat di jejak audit. Tanpa tanggal: 7 hari terakhir.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" }, from: { type: "string" }, to: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "baca_insiden",
    description: "Baca laporan insiden (KTD, KNC, KPC, sentinel) yang diisi Direktur atau dokter. Pembacaan dicatat di jejak audit. Tanpa tanggal: 7 hari terakhir.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" }, from: { type: "string" }, to: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "sinkronkan_halaman",
    description: "Sinkronkan jadwal baseline, Task Vault, Morning Brief (/), Arahan (/arahan), dan Warta (/berita) untuk satu tanggal.",
    inputSchema: {
      type: "object",
      properties: { date: { type: "string" }, request_id: REQUEST_ID_SCHEMA, approval_id: APPROVAL_ID_SCHEMA },
      required: [],
      additionalProperties: false,
    },
  },
];
