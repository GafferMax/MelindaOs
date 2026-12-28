import { sharedRetriever } from "../ask/http";
import { composeFullExecutiveBrief } from "../composer/compose";
import { detectFacts } from "../composer/facts";
import { submitDailyDocument, submitDailyDocumentFile } from "../daily/daily-documents";
import { auditClinicalRead, listClinicalEntries } from "../clinical/clinical-store";
import type { ClinicalKind, StoredClinicalEntry } from "../clinical/clinical-types";
import { canonicalHash, DirectorStoreError } from "../director/director-store";
import { validReportDate, wibDate } from "../director/director-data";
import { parseInstructionInput, type Instruction } from "../director/director-instructions";
import { readExecutivePlan } from "../executive/executive-office-api";
import { logError } from "../log";
import { readMedifySnapshot } from "../medify/medify-snapshot-store";
import { parseMelindaBrief } from "../melinda/melinda-brief-contract";
import { readMelindaBrief } from "../melinda/melinda-brief-store";
import { composeNewsEdition } from "../news/news-composer";
import { parseNewsEdition } from "../news/news-edition-contract";
import { readNewsEdition } from "../news/news-edition-store";
import { findPatientIdentifiers, identifierLabels } from "../phi-guard";
import type { KnowledgeDocument } from "../contracts";
import { getDashboardData, loadKnowledgeChunks, loadKnowledgeDocuments, searchDocuments } from "../repository";
import { parseScheduleSubmission } from "../tasks/contract";
import { forRules, isFinal, isOverdue, reminderState } from "../tasks/rules";
import { board, listSchedule, replaceSchedule, vaultLedger, type BoardInstruction } from "../tasks/store";
import { leadBriefRotation, type StructuralRoleId } from "../work-schedule/baseline-schedule";
import { buildEnrichedScheduleForRole, buildFallbackBoardSchedule, buildFallbackOfficePlan } from "../work-schedule/fallbacks";
import { readScheduleOverrides } from "../work-schedule/schedule-overrides";
import { scheduleReadBack, submitVaultTaskFeedback, syncTodayAllPages } from "../work-schedule/sync-and-feedback";
import { applyRule39, COMPLETED_VAULT_TASKS, formatFeedbackNote, resolveVaultTasks, stripExecutiveTag, VAULT_TASKS, type VaultTaskStatus } from "../work-schedule/task-vault";
import { agentMayUse, agentProfile, canonicalTool, knowledgePathAllowed, type McpToolName } from "./agents";
import { projectMedifyForAgent } from "./medify-view";
import { approvalPayloadHash, CONSEQUENTIAL_TOOLS, consumeApproval, completeApproval, recordAudit, requestApproval, startApproval, type AuditEntry } from "./gate";
import { credentialOf, isBotCredential, type McpAuthContext } from "./auth";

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

const STRUCTURAL_ROLE_IDS: readonly StructuralRoleId[] = [
  "direktur",
  "wadir_ops",
  "wadir_keu_sdm",
  "kabag_pelayanan",
  "kabag_umum",
  "kabag_penunjang",
  "kepala_sdm",
  "kepala_keuangan",
];

const VAULT_STATUS_VALUES: readonly VaultTaskStatus[] = [
  "selesai",
  "berjalan",
  "pending_pihak_ketiga",
  "butuh_keputusan_direktur",
  "menunggu_verifikasi_novia",
];

const TASK_FILTERS = ["semua", "menunggu", "lewat_tenggat"] as const;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/;
const REQUEST_ID_SCHEMA = {
  type: "string",
  pattern: REQUEST_ID_PATTERN.source,
  description: "Id permintaan pilihan pemanggil, dipakai ulang saat retry. Wajib untuk token; id sama dengan isi berbeda ditolak.",
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
/** Fields baca_jadwal returns that the store manages itself, so a read item can be sent back as it is. */
const SCHEDULE_READ_ONLY_FIELDS = new Set(["id", "date", "position", "producer", "createdAt", "taskIds"]);

function scheduleSubmission(args: Record<string, unknown>): ReturnType<typeof parseScheduleSubmission> {
  const items = Array.isArray(args.items)
    ? args.items.map((item: unknown) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const fields = item as Record<string, unknown>;
        // A read item names its own day; one copied from another day would silently move a meeting.
        if (fields.date !== undefined && fields.date !== args.date) throw new McpToolError(`Butir jadwal bertanggal ${String(fields.date)}, bukan ${String(args.date)}.`);
        return Object.fromEntries(Object.entries(fields).filter(([key]) => !SCHEDULE_READ_ONLY_FIELDS.has(key)));
      })
    : args.items;
  try {
    return parseScheduleSubmission({ date: args.date, items });
  } catch (error) {
    throw new McpToolError(error instanceof Error ? error.message : "Format jadwal tidak valid.");
  }
}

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

export class McpToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpToolError";
  }
}

function resolveDate(raw: unknown, now: Date): string {
  if (typeof raw === "string" && raw.trim()) {
    const d = raw.trim();
    if (!validReportDate(d)) throw new McpToolError("Tanggal tidak valid. Gunakan format YYYY-MM-DD.");
    return d;
  }
  return wibDate(now);
}

function assertNoPhi(payload: unknown): void {
  const found = new Set<ReturnType<typeof findPatientIdentifiers>[number]>();
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      for (const id of findPatientIdentifiers(value)) found.add(id);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value && typeof value === "object") {
      for (const child of Object.values(value)) visit(child);
    }
  };
  visit(payload);
  if (found.size > 0) {
    throw new McpToolError(
      `Payload memuat indikator data pasien (${[...found].map((id) => identifierLabels[id]).join(", ")}). Hapus lalu kirim ulang.`
    );
  }
}

/** Indonesian-key view of one clinical entry, the way the other MCP read tools answer. */
function clinicalView(entry: StoredClinicalEntry): Record<string, unknown> {
  const head = { id: entry.id, tanggal: entry.date, shift: entry.shift, unit: entry.unit, dicatat_oleh: entry.createdBy, direvisi: entry.revision };
  if (entry.kind === "handover") {
    const p = entry.payload;
    return { ...head, pasien: p.patient, no_rm: p.rm, ruang: p.room, situasi: p.situation, latar_belakang: p.background, penilaian: p.assessment, rekomendasi: p.recommendation, tindakan_belum_selesai: p.pending, diserahkan_oleh: p.from, diterima_oleh: p.to };
  }
  if (entry.kind === "roster") return { ...head, petugas: entry.payload.people.map((person) => ({ nama: person.name, peran: person.role })), catatan: entry.payload.notes };
  const p = entry.payload;
  return { ...head, jam: p.time, lokasi: p.place, jenis: p.type, grading: p.grade, kronologi: p.chronology, tindak_lanjut: p.followUp, status_penanganan: p.progress, pelapor: p.reporter };
}

/**
 * Read clinical entries for an MCP caller. Every caller shares one identity, so each read is written to the audit table
 * first; if that write fails the data is not returned (fail closed).
 */
async function readClinical(kind: ClinicalKind, args: Record<string, unknown>, ctx: McpAuthContext, now: Date): Promise<unknown> {
  if (!ctx.config) return { status: "tidak_tersedia", pesan: "Data klinis hanya tersedia saat dashboard memakai penyimpanan Supabase." };
  let from: string;
  let to: string;
  if (typeof args.date === "string" && args.date.trim()) {
    from = to = resolveDate(args.date, now);
  } else {
    to = typeof args.to === "string" && args.to.trim() ? resolveDate(args.to, now) : wibDate(now);
    from = typeof args.from === "string" && args.from.trim() ? resolveDate(args.from, now) : wibDate(new Date(now.getTime() - 6 * 86_400_000));
  }
  if (from > to) throw new McpToolError("Tanggal awal tidak boleh setelah tanggal akhir.");
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 30) throw new McpToolError("Rentang tanggal maksimal 31 hari.");
  let limit = 50;
  if (args.limit !== undefined) {
    if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100) throw new McpToolError("Parameter 'limit' harus bilangan bulat 1–100.");
    limit = args.limit;
  }
  const entries = await listClinicalEntries(ctx.config, { kind, from, to, status: "aktif", limit });
  try {
    await auditClinicalRead(ctx.config, { kind, reader: `${ctx.agentId}:${ctx.mode}:${credentialOf(ctx)}`, count: entries.length, detail: { from, to, limit, ids: entries.map((entry) => entry.id) } });
  } catch {
    throw new McpToolError("Pencatatan audit pembacaan gagal; data klinis tidak dikirim. Coba lagi.");
  }
  return { status: "ok", dari: from, sampai: to, jumlah: entries.length, mungkin_terpotong: entries.length === limit, entri: entries.map(clinicalView) };
}

/** Board rows plus archived Task Vault updates, for tools that resolve the vault or build schedules from it. */
async function vaultInstructions(ctx: McpAuthContext, now: Date): Promise<BoardInstruction[]> {
  if (!ctx.config) return [];
  return vaultLedger(ctx.config, { now: now.toISOString() }).catch(() => [] as BoardInstruction[]);
}

async function safeInstructions(ctx: McpAuthContext, now: Date): Promise<BoardInstruction[]> {
  if (!ctx.config) return [];
  const res = await board(ctx.config, { now: now.toISOString() }).catch(() => ({ instructions: [] as BoardInstruction[] }));
  return res.instructions;
}

const tokenCaller = (ctx: McpAuthContext) => ctx.mode === "agent_token" || ctx.mode === "master_token";

/** Knowledge hidden from tokens; only the Director session, local file mode and a `fullAccess` profile see it. */
const TOKEN_HIDDEN_AUTHORITY = "L5_CLINICAL_ONLY";

/**
 * The documents this caller may see. A token without `fullAccess` never gets an L5_CLINICAL_ONLY document, not even its title. A profile
 * with a folder allow-list also misses every other path, and a credential or HR folder even when the allow-list matches.
 */
function visibleDocuments(docs: KnowledgeDocument[], ctx: McpAuthContext): KnowledgeDocument[] {
  const caller = agentProfile(ctx.agentId);
  const open = tokenCaller(ctx) && !caller?.fullAccess ? docs.filter((doc) => doc.authorityLevel !== TOKEN_HIDDEN_AUTHORITY) : docs;
  const scope = caller?.knowledgePaths;
  if (!scope) return open;
  return open.filter((doc) => knowledgePathAllowed(doc.path, scope));
}

/**
 * The caller's request id, scoped to its agent so two agents never share one. Bots that share `director-legacy` are
 * scoped further by credential name, so one bot can neither replay nor consume another bot's approval; a credential
 * name has no "_", so the first "_" ends the prefix and no two prefixes collide. Token callers must send one on every
 * write; the Director session and local file mode may still omit it.
 */
function requestIdPrefix(ctx: McpAuthContext): string {
  return isBotCredential(ctx) ? `${ctx.agentId}.${credentialOf(ctx)}_` : `${ctx.agentId}-`;
}

/**
 * The name the Director sees on an approval: the agent, plus which legacy credential asked. A bot name is chosen by the
 * operator and may equal an agent id, so it is marked "bot" to keep "director-legacy (bot katt)" apart from the agent.
 */
function requesterLabel(ctx: McpAuthContext): string {
  if (isBotCredential(ctx)) return `${ctx.agentId} (bot ${credentialOf(ctx)})`;
  return ctx.mode === "master_token" ? `${ctx.agentId} (shared)` : ctx.agentId;
}

function requestIdFor(args: Record<string, unknown>, ctx: McpAuthContext): string | null {
  if (args.request_id === undefined) {
    if (tokenCaller(ctx)) throw new McpToolError("Parameter 'request_id' wajib untuk token.");
    return null;
  }
  if (typeof args.request_id !== "string" || !REQUEST_ID_PATTERN.test(args.request_id)) {
    throw new McpToolError("Parameter 'request_id' harus 8–100 karakter: huruf, angka, titik, titik dua, garis bawah, atau tanda hubung.");
  }
  return `${requestIdPrefix(ctx)}${args.request_id}`;
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;

/** Open and archived Task Vault ids: an arahan with one of them would rewrite that task's resolved state. */
function isVaultTaskId(id: string): boolean {
  const value = id.trim();
  return [...VAULT_TASKS, ...COMPLETED_VAULT_TASKS].some((task) => task.id === value);
}

/**
 * Task Vault reads [STATUS:…], [PIHAK3:…] and [EKSEKUTIF] from a note. A non-Director note holding any of them, even
 * split by other text or hidden with format characters, is refused rather than stripped, so nesting cannot rebuild one.
 */
function hasVaultTag(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const flat = value.replace(/\p{Cf}/gu, "").replace(/\s+/g, "").toUpperCase();
  return flat.includes("[STATUS:") || flat.includes("[PIHAK3:") || flat.includes("EKSEKUTIF]") || flat.includes("[EKSEKUTIF");
}

const MAX_PROPOSAL_CHARS = 20_000;

function knowledgeTarget(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
}

/** The proposed document, found the way baca_dokumen finds it: a hidden document answers exactly like a missing one. */
async function proposalDocument(args: Record<string, unknown>, ctx: McpAuthContext): Promise<KnowledgeDocument> {
  const target = knowledgeTarget(args.path);
  const docs = visibleDocuments(await loadKnowledgeDocuments(), ctx);
  const doc = docs.find((d) => d.path === target || d.path === `knowledge/${target}`) ?? docs.find((d) => d.docId && d.docId.toLowerCase() === target.toLowerCase());
  if (!doc) throw new McpToolError(`Dokumen '${target}' tidak ditemukan di indeks knowledge APPROVED.`);
  return doc;
}

/**
 * What a consequential call changes and what the Director reads before approving. It validates the arguments first, so
 * no approval is queued for an invalid call and no patient identifier reaches the approval, the audit or the panel.
 * The date is resolved, so an approval for one day cannot run on another.
 */
function prepareApproval(tool: McpToolName, args: Record<string, unknown>, now: Date): { resource: string; summary: string } {
  // Scanned as stored: without the approval id (a server UUID whose digits must not read as a patient identifier) and
  // without format characters, so a zero-width character cannot split an identifier that the stored text then shows.
  assertNoPhi(reviewArgs(args));
  // Format characters (bidi overrides, zero-width) are dropped, so agent text cannot disguise itself in the panel.
  const short = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\p{Cf}/gu, "").trim().replace(/\s+/g, " ").slice(0, max) : "");
  switch (tool) {
    case "ubah_status_tugas": {
      const task = VAULT_TASKS.find((candidate) => candidate.id === short(args.task_id, 80));
      const status = args.status as VaultTaskStatus;
      if (!task || !VAULT_STATUS_VALUES.includes(status)) throw new McpToolError("Parameter 'task_id' dan 'status' wajib diisi dengan nilai yang valid.");
      if (hasVaultTag(args.catatan) || hasVaultTag(args.pihak_ketiga)) throw new McpToolError("Catatan dan pihak ketiga tidak boleh memuat tag [STATUS:], [PIHAK3:], atau [EKSEKUTIF].");
      return { resource: `task:${task.id}`, summary: `Ubah status "${task.title.slice(0, 140)}" menjadi ${status}${args.catatan ? `. Catatan: ${short(args.catatan, 160)}` : ""}` };
    }
    case "buat_arahan": {
      const itemId = short(args.itemId, 81);
      if (itemId && !SAFE_ID_PATTERN.test(itemId)) throw new McpToolError("Parameter 'itemId' hanya boleh huruf, angka, titik, titik dua, garis bawah, atau tanda hubung.");
      if (itemId && isVaultTaskId(itemId)) throw new McpToolError("Parameter 'itemId' tidak boleh berupa id tugas Task Vault; ubah status tugas lewat ubah_status_tugas.");
      if (hasVaultTag(args.note) || hasVaultTag(args.itemTitle)) throw new McpToolError("Catatan dari token tidak boleh memuat tag [STATUS:], [PIHAK3:], atau [EKSEKUTIF].");
      const title = short(args.itemTitle, 160);
      if (!title) throw new McpToolError("Parameter 'itemTitle' wajib diisi.");
      return { resource: `arahan:${itemId || "baru"}`, summary: `Arahan baru: "${title}"${args.note ? `. Catatan: ${short(args.note, 160)}` : ""}` };
    }
    case "simpan_jadwal": {
      const parsed = scheduleSubmission(args);
      const titles = parsed.items.slice(0, 4).map((item) => `${item.start} ${item.title.slice(0, 40)}`).join("; ");
      return { resource: `jadwal:${parsed.date}`, summary: `Ganti jadwal Direktur ${parsed.date}: ${parsed.items.length} agenda (${titles}${parsed.items.length > 4 ? "; …" : ""})` };
    }
    case "terbitkan_morning_brief":
    case "terbitkan_warta": {
      const date = resolveDate(args.date, now);
      const warta = tool === "terbitkan_warta";
      // The Director must see what will be published, so a token sends the content itself; nothing is composed at run time.
      const content = args[warta ? "edition" : "brief"];
      if (!content || typeof content !== "object" || Array.isArray(content)) {
        throw new McpToolError(`Dari token, '${warta ? "edition" : "brief"}' wajib dikirim lengkap agar Direktur dapat meninjau isinya sebelum terbit.`);
      }
      // The content is stored under its own date; it must be the day this approval names.
      const contentDate = (content as Record<string, unknown>)[warta ? "date" : "dateIso"];
      if (contentDate !== date) throw new McpToolError(`Tanggal di isi ${warta ? "Warta" : "Morning Brief"} (${String(contentDate)}) harus sama dengan tanggal ${date}.`);
      return { resource: `${warta ? "warta" : "brief"}:${date}`, summary: `Terbitkan ${warta ? "Warta" : "Morning Brief"} ${date} dengan isi yang dikirim agent (lihat argumen lengkap)` };
    }
    case "usulkan_edit_dokumen": {
      // Only the listed fields reach the stored approval, so nothing can ride along under another property name.
      const extra = Object.keys(args).filter((key) => !["path", "bagian", "teks_usulan", "alasan", "request_id", "approval_id"].includes(key));
      if (extra.length) throw new McpToolError(`Parameter tidak dikenal: ${extra.slice(0, 3).map((key) => key.replace(/[^A-Za-z0-9_]/g, "?").slice(0, 40)).join(", ")}.`);
      const target = knowledgeTarget(args.path);
      const text = typeof args.teks_usulan === "string" ? args.teks_usulan : "";
      const reason = short(args.alasan, 500);
      if (!target || target.length > 150) throw new McpToolError("Parameter 'path' wajib diisi, paling panjang 150 karakter.");
      if (!text.trim() || text.length > MAX_PROPOSAL_CHARS) throw new McpToolError(`Parameter 'teks_usulan' wajib diisi, paling panjang ${MAX_PROPOSAL_CHARS} karakter; pecah usulan besar per bagian.`);
      if (!reason) throw new McpToolError("Parameter 'alasan' wajib diisi.");
      if (args.bagian !== undefined && (typeof args.bagian !== "string" || args.bagian.length > 200)) throw new McpToolError("Parameter 'bagian' harus teks, paling panjang 200 karakter.");
      const section = short(args.bagian, 80);
      return { resource: `dokumen:${target}`, summary: `Usulan edit ${target}${section ? ` (bagian "${section}")` : ""}: ${short(args.alasan, 160)} (lihat teks lengkap di argumen)` };
    }
    default: {
      const date = resolveDate(args.date, now);
      return { resource: `sinkron:${date}`, summary: `Sinkronkan jadwal, Morning Brief, dan Warta ${date} dari data tersimpan` };
    }
  }
}

/** Execution and verification for the audit and approval record, read from the tool's own answer. */
function outcomeOf(tool: McpToolName, output: unknown): { execution: "ok" | "partial" | "failed"; verification: "verified" | "unverified" | "not_applicable"; summary: Record<string, string> } {
  const out = (output && typeof output === "object" ? output : {}) as Record<string, unknown>;
  if (tool === "sinkronkan_halaman" && typeof out.outcome === "string") {
    const outcome = out.outcome;
    return {
      execution: outcome === "failed" ? "failed" : outcome === "partial" ? "partial" : "ok",
      verification: outcome === "success" ? "verified" : "unverified",
      summary: { outcome },
    };
  }
  if (!CONSEQUENTIAL_TOOLS.has(tool)) return { execution: "ok", verification: "not_applicable", summary: {} };
  const instruction = out.instruction as { id?: unknown } | undefined;
  const receipt = out.receipt as { id?: unknown; payloadHash?: unknown } | undefined;
  const id = typeof out.instructionId === "string" ? out.instructionId : typeof instruction?.id === "string" ? instruction.id : typeof receipt?.id === "string" ? receipt.id : null;
  const verified = out.verified === true || Boolean(id && (tool !== "terbitkan_morning_brief" && tool !== "terbitkan_warta" || typeof receipt?.payloadHash === "string"));
  return { execution: "ok", verification: verified ? "verified" : "unverified", summary: id ? { id: id.slice(0, 80) } : {} };
}

function mapStoreConflict(error: unknown, args: Record<string, unknown>): never {
  if (error instanceof DirectorStoreError && error.status === 409 && args.request_id !== undefined) {
    throw new McpToolError("request_id ini sudah dipakai untuk isi yang berbeda; kirim ulang dengan isi yang sama atau id baru.");
  }
  throw error;
}

/**
 * Authorise, then run. Every caller, alias and direct call passes this one check; unknown names and agents are refused.
 * A token caller reaches a consequential tool only through a human approval bound to its exact request, unless its profile
 * has `fullAccess`. A document proposal is always queued: it only ever stores a request, so there is nothing to run directly.
 */
export async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpAuthContext,
  now = new Date()
): Promise<unknown> {
  const tool = canonicalTool(name);
  if (!tool || !agentMayUse(ctx.agentId, tool)) {
    await recordAudit(ctx, { tool: tool ?? (name.replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 80) || "?"), authorization: "denied", execution: "not_run", verification: "not_applicable", detail: { reason: tool ? "profile" : "unknown_tool" } });
    throw new McpToolError(tool ? `Akses ditolak: agent '${ctx.agentId}' tidak diizinkan memakai '${name}'.` : `Tool '${name}' tidak ditemukan.`);
  }
  if (CONSEQUENTIAL_TOOLS.has(tool) && tokenCaller(ctx)) {
    const direct = agentProfile(ctx.agentId)?.fullAccess === true && tool !== "usulkan_edit_dokumen";
    return direct ? runDirectWrite(tool, args, ctx, now) : runApproved(tool, args, ctx, now);
  }
  let output: unknown;
  try {
    output = await runTool(tool, args, ctx, now);
  } catch (error) {
    await recordAudit(ctx, { tool, authorization: "allowed", execution: "failed", verification: "not_applicable", detail: { error: error instanceof McpToolError ? "rejected" : "error" } });
    mapStoreConflict(error, args);
  }
  const result = outcomeOf(tool, output);
  await recordAudit(ctx, { tool, authorization: "allowed", execution: result.execution, verification: result.verification, detail: result.summary });
  return output;
}

/**
 * A `fullAccess` token's write: no approval, so the audit is the only record of who changed what. The start row is written
 * first and a write that cannot be recorded does not run. A request_id stays required, so a retried flow is traceable.
 */
async function runDirectWrite(tool: McpToolName, args: Record<string, unknown>, ctx: McpAuthContext, now: Date): Promise<unknown> {
  const requestId = requestIdFor(args, ctx);
  const entry = { tool, requestId, authorization: "allowed" as const };
  if (ctx.config && !(await recordAudit(ctx, { ...entry, execution: "started", verification: "not_applicable" }))) {
    throw new McpToolError("Jejak audit tidak dapat ditulis, jadi tool tidak dijalankan. Coba lagi nanti.");
  }
  let output: unknown;
  try {
    output = await runTool(tool, reviewArgs(args), ctx, now);
  } catch (error) {
    await recordAudit(ctx, { ...entry, execution: "failed", verification: "not_applicable", detail: { error: error instanceof McpToolError ? "rejected" : "error" } });
    mapStoreConflict(error, args);
  }
  const result = outcomeOf(tool, output);
  await recordAudit(ctx, { ...entry, execution: result.execution, verification: result.verification, detail: result.summary });
  return output;
}

/** The arguments as reviewed and run: without the approval reference, with format characters removed from strings. */
function reviewArgs(args: Record<string, unknown>): Record<string, unknown> {
  const clean = (value: unknown): unknown =>
    typeof value === "string" ? value.replace(/\p{Cf}/gu, "")
      : Array.isArray(value) ? value.map(clean)
        : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]))
          : value;
  const rest: Record<string, unknown> = { ...args };
  delete rest.approval_id;
  return clean(rest) as Record<string, unknown>;
}
/**
 * After an unknown outcome the same request_id must be used again: it reopens the approval for a new Director decision
 * and keeps the write's request-keyed idempotency, so a write that did land is not made twice.
 */
const UNKNOWN_OUTCOME_MESSAGE =
  "Hasil jalannya sebelumnya tidak diketahui, jadi tool tidak dijalankan ulang. Periksa hasilnya dulu. Bila perlu mencoba lagi, panggil ulang tool ini dengan argumen dan request_id yang sama persis tanpa approval_id; Direktur akan diminta menyetujuinya lagi.";
/** What the panel can show in full; a larger request is refused instead of approved half-read. */
const MAX_REVIEW_ARGS_CHARS = 48_000;

/** Every outcome of a token write leaves an audit row, including a refusal before any approval exists. */
async function runApproved(tool: McpToolName, args: Record<string, unknown>, ctx: McpAuthContext, now: Date): Promise<unknown> {
  let audited = false;
  let requestId: string | null = null;
  let resource: string | null = null;
  const audit = async (entry: Omit<AuditEntry, "tool" | "requestId" | "resource">) => {
    audited = true;
    return recordAudit(ctx, { tool, requestId, resource, ...entry });
  };
  try {
    return await runApprovedSteps(tool, args, ctx, now, audit, (id, res) => { requestId = id; resource = res; });
  } catch (error) {
    if (!audited) await audit({ authorization: "denied", execution: "not_run", verification: "not_applicable", detail: { reason: error instanceof McpToolError ? "rejected" : "error" } });
    throw error;
  }
}

async function runApprovedSteps(
  tool: McpToolName,
  args: Record<string, unknown>,
  ctx: McpAuthContext,
  now: Date,
  audit: (entry: Omit<AuditEntry, "tool" | "requestId" | "resource">) => Promise<boolean>,
  bind: (requestId: string, resource: string) => void
): Promise<unknown> {
  if (!ctx.config) throw new McpToolError("Tool tulis dari token butuh penyimpanan Supabase untuk persetujuan Direktur.");
  const requestId = requestIdFor(args, ctx) as string;
  let { resource, summary } = prepareApproval(tool, args, now);
  // A proposal is bound to the document's own path, however the agent named it (doc_id, with or without knowledge/).
  if (tool === "usulkan_edit_dokumen") ({ resource, summary } = prepareApproval(tool, { ...args, path: (await proposalDocument(args, ctx)).path }, now));
  bind(requestId, resource);
  const binding = { requester: ctx.agentId, tool, resource, requestId, payloadHash: approvalPayloadHash(tool, args) };

  if (args.approval_id === undefined) {
    const reviewed = reviewArgs(args);
    if (JSON.stringify(reviewed).length > MAX_REVIEW_ARGS_CHARS) {
      throw new McpToolError("Isi permintaan terlalu besar untuk ditinjau Direktur dalam satu persetujuan; pecah menjadi beberapa permintaan.");
    }
    let approval;
    try {
      ({ approval } = await requestApproval(ctx.config, binding, `${requesterLabel(ctx)}: ${summary}`.slice(0, 400), reviewed));
    } catch (error) {
      if (error instanceof DirectorStoreError && error.code === "too_many_pending") {
        throw new McpToolError("Sudah ada 20 permintaan agent ini yang menunggu Direktur; tunggu keputusan sebelum mengirim yang baru.");
      }
      if (error instanceof DirectorStoreError && error.code === "too_many_reopens") {
        throw new McpToolError("Permintaan ini sudah terlalu sering diajukan ulang; laporkan ke Direktur dan jangan panggil ulang.");
      }
      mapStoreConflict(error, args);
    }
    // The audit showed by then that an earlier run finished: nothing is asked again.
    if (approval.status === "completed") {
      await audit({ authorization: "denied", approvalId: approval.id, execution: "not_run", verification: "not_applicable", detail: { reason: "already_run" } });
      return { status: "sudah_dijalankan", approval_id: approval.id, hasil: approval.outcome };
    }
    // A decided-against or lapsed request is final; waiting would never end, and a new request_id is the Director's call.
    if (approval.status === "rejected" || approval.status === "expired") {
      await audit({ authorization: "denied", approvalId: approval.id, execution: "not_run", verification: "not_applicable", detail: { reason: approval.status } });
      return {
        status: approval.status === "rejected" ? "ditolak" : "kedaluwarsa",
        approval_id: approval.id,
        pesan: approval.status === "rejected"
          ? "Direktur menolak permintaan ini. Jangan kirim ulang, juga dengan request_id baru, tanpa arahan Direktur."
          : "Permintaan ini kedaluwarsa tanpa dijalankan. Kirim ulang dengan request_id baru bila masih perlu.",
      };
    }
    // Already decided or under way: say so instead of "waiting for the Director".
    if (approval.status === "approved" || approval.status === "failed" || approval.status === "consumed") {
      await audit({ authorization: "denied", approvalId: approval.id, execution: "not_run", verification: "not_applicable", detail: { reason: approval.status } });
      return approval.status === "consumed"
        ? { status: "sedang_berjalan", approval_id: approval.id, pesan: "Permintaan ini sedang atau sudah dijalankan. Jangan panggil ulang sekarang; periksa hasilnya dulu." }
        : { status: "disetujui", approval_id: approval.id, pesan: "Direktur sudah menyetujui permintaan ini. Panggil ulang tool ini dengan argumen yang sama persis ditambah approval_id." };
    }
    await audit({ authorization: "approval_required", approvalId: approval.id, execution: "not_run", verification: "not_applicable" });
    return {
      status: "approval_required",
      approval_id: approval.id,
      approval_status: approval.status,
      expires_at: approval.expiresAt,
      pesan: "Menunggu persetujuan Direktur di /director-review. Setelah disetujui, panggil ulang tool ini dengan argumen yang sama persis ditambah approval_id.",
    };
  }
  if (typeof args.approval_id !== "string" || !UUID_PATTERN.test(args.approval_id)) throw new McpToolError("Parameter 'approval_id' tidak valid.");
  const approvalId = args.approval_id;

  let consumed;
  try {
    consumed = await consumeApproval(ctx.config, approvalId, binding);
  } catch (error) {
    if (error instanceof DirectorStoreError && (error.code === "mismatch" || error.code === "not_found")) {
      await audit({ authorization: "denied", approvalId, execution: "not_run", verification: "not_applicable", detail: { reason: error.code } });
      throw new McpToolError("Persetujuan ini tidak cocok dengan permintaan: agent, tool, sumber daya, request_id, dan isi harus sama persis.");
    }
    throw error;
  }
  if (!consumed.consumed) {
    await audit({ authorization: "denied", approvalId, execution: "not_run", verification: "not_applicable", detail: { reason: consumed.approval.status } });
    if (consumed.approval.status === "completed" && consumed.approval.outcome?.execution === "unknown") {
      return { status: "hasil_tidak_diketahui", approval_id: approvalId, pesan: UNKNOWN_OUTCOME_MESSAGE };
    }
    return { status: consumed.approval.status === "completed" ? "sudah_dijalankan" : consumed.approval.status, approval_id: approvalId, hasil: consumed.approval.outcome };
  }

  const config = ctx.config;
  const approved = consumed.approval;
  // Every allowed row of this run names its epoch, so a reopened approval does not read the previous epoch's rows.
  const epoch = approved.epoch ?? 0;
  const fence = { attempt: approved.attempts, epoch };
  const complete = async (result: "completed" | "failed", outcome: Record<string, unknown>) => {
    // One retry. The attempt fences it: a run that lost its attempt to a retake cannot close the newer run.
    for (let retry = 0; retry < 2; retry += 1) {
      try {
        await completeApproval(config, approvalId, requestId, fence, result, outcome);
        return true;
      } catch (error) {
        logError("mcp_approval_complete", error);
      }
    }
    return false;
  };

  // The database checks the attempt and lease, reads the approval's audit and writes the start row in one locked step, so
  // a retake never runs twice and a stalled run that lost its lease cannot start late.
  let start;
  try {
    start = await startApproval(config, ctx, approvalId, requestId, fence);
  } catch (error) {
    logError("mcp_approval_start", error);
    // The start row may or may not have landed; a failed approval with an unbalanced start is closed as unknown on retake.
    await complete("failed", { error: "audit_unavailable" });
    throw new McpToolError("Jejak audit tidak dapat ditulis, jadi tool tidak dijalankan. Coba lagi nanti dengan approval_id yang sama.");
  }
  if (start.state === "done") {
    await audit({ authorization: "denied", approvalId, execution: "not_run", verification: "not_applicable", detail: { reason: "already_run" } });
    return { status: "sudah_dijalankan", approval_id: approvalId };
  }
  if (start.state === "unknown") {
    await audit({ authorization: "denied", approvalId, execution: "not_run", verification: "not_applicable", detail: { reason: "outcome_unknown" } });
    throw new McpToolError(UNKNOWN_OUTCOME_MESSAGE);
  }
  if (start.state !== "start") {
    await audit({ authorization: "denied", approvalId, execution: "not_run", verification: "not_applicable", detail: { reason: "stale" } });
    throw new McpToolError("Giliran jalan untuk persetujuan ini sudah lewat atau diambil panggilan lain, jadi tool tidak dijalankan.");
  }

  // Run exactly what the Director reviewed, resolved as of the moment it was requested.
  const runArgs = approved.args && typeof approved.args === "object" && Object.keys(approved.args).length ? approved.args : reviewArgs(args);
  const runAt = Number.isFinite(Date.parse(approved.createdAt)) ? new Date(approved.createdAt) : now;
  let output: unknown;
  try {
    output = await runTool(tool, runArgs, ctx, runAt);
  } catch (error) {
    // A refusal or a store conflict wrote nothing, so the approval stays retryable. Any other error may have happened after
    // the write committed (a timeout, say): that is recorded as unknown and never retried under this approval.
    const known = error instanceof McpToolError || (error instanceof DirectorStoreError && error.status === 409);
    // The outcome row comes first, so a retake opened by the completion already sees how this start ended. Only a refusal
    // (nothing written) settles the start for a retry.
    await audit({ authorization: "allowed", approvalId, execution: "failed", verification: "not_applicable", detail: { epoch, run: known ? "refused" : "unknown" } });
    if (!known) {
      logError("mcp_tool_run", error);
      await complete("completed", { execution: "unknown", error: "error" });
      throw new McpToolError(UNKNOWN_OUTCOME_MESSAGE);
    }
    await complete("failed", { error: error instanceof McpToolError ? "rejected" : "conflict" });
    mapStoreConflict(error, args);
  }
  const result = outcomeOf(tool, output);
  const outcome = { execution: result.execution, verification: result.verification, ...result.summary };
  // A partial or failed sync may already have written some pages, so it is final: the approval closes and is never rerun;
  // another sync needs a new request and a new Director decision. Its final row comes first, so even a lost completion
  // leaves a retake that sees the run finished.
  // The finishing row comes before the completion, with one retry: either one is enough for a retake to see the run
  // finished. A run whose write landed but left neither could be reopened and run again, so that case is a hard error.
  const detail: Record<string, string | number> = { ...result.summary, epoch };
  if (result.execution !== "ok") detail.run = "final";
  const entry = { authorization: "allowed" as const, approvalId, execution: result.execution, verification: result.verification, detail };
  let rowRecorded = (await audit(entry)) || (await audit(entry));
  const recorded = await complete("completed", outcome);
  // One last try of the outcome row after the completion retries, when the store may be back: without either record a
  // later retake cannot tell this run from one whose outcome is unknown, and a reopen could run it again.
  if (!rowRecorded && !recorded) rowRecorded = await audit(entry);
  // The run is on record but the approval is still open: leave a marker for operations (agent_run_state ignores it).
  if (rowRecorded && !recorded) {
    await audit({ authorization: "denied", approvalId, execution: "not_run", verification: "not_applicable", detail: { reason: "completion_unrecorded", epoch } });
  }
  if (!rowRecorded && !recorded) {
    logError("mcp_run_unrecorded", new Error(`approval ${approvalId} ran but neither its outcome row nor its completion was recorded`));
    throw new McpToolError("Tool sudah dijalankan, tetapi hasilnya tidak dapat dicatat. Jangan panggil ulang dan jangan kirim request_id baru; laporkan ke Direktur.");
  }
  if (result.execution !== "ok") return output;
  if (!recorded && output && typeof output === "object" && !Array.isArray(output)) {
    return { ...output, peringatan: "Tool sudah dijalankan, tetapi status persetujuan belum tercatat. Jangan panggil ulang; laporkan ke Direktur." };
  }
  return output;
}

async function runTool(name: string, args: Record<string, unknown>, ctx: McpAuthContext, now: Date): Promise<unknown> {
  switch (name) {
    case "agent_overview": {
      const allowedTools = MCP_TOOLS.filter((t) => agentMayUse(ctx.agentId, t.name)).map((t) => t.name);
      const profile = agentProfile(ctx.agentId);
      const caller = {
        status: "ok",
        accessLevel: profile?.label ?? null,
        iconUrl: MCP_LOGO_URL,
        mode: ctx.mode,
        callerAgent: ctx.agentId,
        allowedTools,
        toolCount: allowedTools.length,
        ...(profile?.medifySections ? { bagianMedify: profile.medifySections } : {}),
      };
      try {
        const data = await getDashboardData();
        return { ...caller, documentCount: data.documentCount, validation: data.validation };
      } catch (error) {
        logError("mcp_agent_overview_degraded", error);
        return { ...caller, knowledgeIndexAvailable: false, documentCount: 0 };
      }
    }

    case "daftar_dokumen":
    case "knowledge_list": {
      let docs = visibleDocuments(await loadKnowledgeDocuments(), ctx);
      if (typeof args.category === "string" && args.category.trim()) {
        const cat = args.category.trim().toUpperCase();
        docs = docs.filter((d) => d.category === cat);
      }
      if (typeof args.domain === "string" && args.domain.trim()) {
        const dom = args.domain.trim().toLowerCase();
        docs = docs.filter((d) => d.domain.toLowerCase().includes(dom));
      }
      if (typeof args.department === "string" && args.department.trim()) {
        const dept = args.department.trim().toLowerCase();
        docs = docs.filter((d) => d.department.toLowerCase().includes(dept));
      }
      if (typeof args.q === "string" && args.q.trim()) {
        const q = args.q.trim().toLowerCase();
        docs = docs.filter((d) => d.title.toLowerCase().includes(q) || d.docId.toLowerCase().includes(q) || d.path.toLowerCase().includes(q));
      }
      const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.max(0, Math.floor(args.offset)) : 0;
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(200, Math.max(1, Math.floor(args.limit))) : 50;
      return {
        total: docs.length,
        offset,
        limit,
        documents: docs.slice(offset, offset + limit).map((doc) => ({
          path: doc.path,
          category: doc.category,
          title: doc.title,
          docId: doc.docId,
          domain: doc.domain,
          department: doc.department,
          lastReviewed: doc.lastReviewed,
          tags: doc.tags,
          ...(doc.aiFills ? { aiFills: doc.aiFills } : {}),
        })),
      };
    }

    case "cari_dokumen":
    case "knowledge_search": {
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new McpToolError("Parameter 'query' wajib diisi.");
      }
      const query = args.query.trim();
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(50, Math.max(1, Math.floor(args.limit))) : 12;
      const [allDocs, retriever] = await Promise.all([loadKnowledgeDocuments(), sharedRetriever()]);
      const docs = visibleDocuments(allDocs, ctx);
      const docHits = searchDocuments(docs, query, limit);
      // The chunk index holds every document, so a token asks for more hits and drops chunks of hidden documents.
      const visiblePaths = new Set(docs.map((doc) => doc.path));
      const chunkHits = docs.length === allDocs.length
        ? retriever.search(query, limit)
        : retriever.search(query, Math.min(200, limit * 4)).filter(({ chunk }) => visiblePaths.has(chunk.path)).slice(0, limit);
      return {
        query,
        documents: docHits,
        chunks: chunkHits.map(({ chunk, score }) => ({
          id: chunk.id,
          docId: chunk.docId,
          path: chunk.path,
          title: chunk.title,
          headingPath: chunk.headingPath,
          score,
          text: chunk.text,
        })),
      };
    }

    case "baca_dokumen":
    case "knowledge_get": {
      if (typeof args.path !== "string" || !args.path.trim()) {
        throw new McpToolError("Parameter 'path' wajib diisi.");
      }
      const target = args.path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
      const [allDocs, chunks] = await Promise.all([loadKnowledgeDocuments(), loadKnowledgeChunks()]);
      // A hidden document answers exactly like a missing one, so a token cannot probe which clinical documents exist.
      const doc = visibleDocuments(allDocs, ctx).find(
        (d) =>
          d.path === target ||
          d.path === `knowledge/${target}` ||
          (d.docId && d.docId.toLowerCase() === target.toLowerCase())
      );
      if (!doc) {
        throw new McpToolError(`Dokumen '${target}' tidak ditemukan di indeks knowledge APPROVED.`);
      }
      const docChunks = chunks.filter((c) => c.path === doc.path);
      const { searchableText, ...meta } = doc;
      return {
        status: "ok",
        document: meta,
        content: docChunks.length > 0 ? docChunks.map((c) => `${c.headingPath.join(" > ")}\n${c.text}`).join("\n\n") : searchableText,
        chunkCount: docChunks.length,
      };
    }

    case "baca_jadwal":
    case "schedule_get": {
      const date = resolveDate(args.date, now);
      if (!ctx.config) {
        return {
          mode: "file",
          date,
          jadwal: buildFallbackBoardSchedule(date, []),
          officePlan: buildFallbackOfficePlan(date, []),
        };
      }
      const [dash, office] = await Promise.allSettled([listSchedule(ctx.config, { date }), readExecutivePlan(ctx.config, date)]);
      if (dash.status === "rejected" && office.status === "rejected") {
        const instructions = await vaultInstructions(ctx, now);
        const overrides = await readScheduleOverrides(ctx.config, date, "direktur");
        return {
          mode: "fallback",
          date,
          jadwal: buildFallbackBoardSchedule(date, instructions, overrides),
          officePlan: buildFallbackOfficePlan(date, instructions, overrides),
        };
      }
      return {
        mode: ctx.mode,
        date,
        jadwal: dash.status === "fulfilled" ? dash.value.items : null,
        rapat: office.status === "fulfilled" ? office.value.meetings : null,
      };
    }

    case "simpan_jadwal":
    case "schedule_replace": {
      const parsed = scheduleSubmission(args);
      assertNoPhi(parsed);
      if (!ctx.config) {
        return {
          status: "accepted",
          mode: "file",
          date: parsed.date,
          count: parsed.items.length,
          items: parsed.items,
          producer: `mcp-${ctx.agentId.toLowerCase()}`,
        };
      }
      const result = await replaceSchedule(ctx.config, {
        date: parsed.date,
        items: parsed.items,
        producer: `mcp-${ctx.agentId.toLowerCase()}`,
      });
      return { status: "stored", ...result, verified: await scheduleReadBack(ctx.config, parsed.date, parsed.items) };
    }

    case "baca_jadwal_struktural": {
      const date = resolveDate(args.date, now);
      const role =
        typeof args.role === "string" && STRUCTURAL_ROLE_IDS.includes(args.role as StructuralRoleId)
          ? (args.role as StructuralRoleId)
          : "direktur";
      const instructions = await vaultInstructions(ctx, now);
      const rotation = leadBriefRotation(date);
      const overrides = await readScheduleOverrides(ctx.config, date, role);
      const { slots } = buildEnrichedScheduleForRole(date, role, instructions, overrides);
      return {
        tanggal: date,
        jabatan: role,
        pekan_lead_brief: rotation.weekIndex,
        pemimpin_lead_brief: rotation.leaderName,
        slot_jadwal: slots,
      };
    }

    case "baca_task_vault": {
      const instructions = await vaultInstructions(ctx, now);
      let tasks = resolveVaultTasks(instructions);
      if (typeof args.domain === "string" && args.domain.trim()) {
        const dom = args.domain.trim().toLowerCase();
        tasks = tasks.filter((t) => t.domain.toLowerCase().includes(dom));
      }
      if (typeof args.status === "string" && VAULT_STATUS_VALUES.includes(args.status as VaultTaskStatus)) {
        tasks = tasks.filter((t) => t.status === args.status);
      }
      if (typeof args.priority === "string" && ["P0", "P1", "P2"].includes(args.priority)) {
        tasks = tasks.filter((t) => t.priority === args.priority);
      }
      return { jumlah: tasks.length, tugas: tasks };
    }

    case "ubah_status_tugas": {
      const taskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
      const requestedStatus = typeof args.status === "string" ? (args.status as VaultTaskStatus) : undefined;
      if (!taskId || !requestedStatus || !VAULT_STATUS_VALUES.includes(requestedStatus)) {
        throw new McpToolError("Parameter 'task_id' dan 'status' wajib diisi dengan nilai yang valid.");
      }
      const task = VAULT_TASKS.find((t) => t.id === taskId);
      if (!task) {
        throw new McpToolError(`Tugas '${taskId}' tidak ditemukan di Task Vault.`);
      }
      // Only the Director's own signed-in session may skip Rule #39; an agent token cannot grant itself that.
      const bypassRule39 = args.bypass_rule39 === true && ctx.mode === "director_session";
      const thirdPartyName = typeof args.pihak_ketiga === "string" ? args.pihak_ketiga : undefined;
      const note = typeof args.catatan === "string" ? args.catatan : undefined;
      // The note and third party are written into the vault feedback that Rule #39 parses; a tag in them would forge it.
      if (ctx.mode !== "director_session" && (hasVaultTag(note) || hasVaultTag(thirdPartyName))) {
        throw new McpToolError("Catatan dan pihak ketiga tidak boleh memuat tag [STATUS:], [PIHAK3:], atau [EKSEKUTIF].");
      }
      const requestId = requestIdFor(args, ctx);
      assertNoPhi({ taskId, thirdPartyName, note });

      if (!ctx.config) {
        const resolvedStatus = applyRule39(requestedStatus, bypassRule39);
        const rule39Applied = resolvedStatus !== requestedStatus;
        const formattedNote = formatFeedbackNote({
          status: resolvedStatus,
          thirdPartyName: thirdPartyName ?? task.thirdPartyName,
          text:
            note?.trim() ||
            (rule39Applied
              ? "Dilaporkan selesai oleh staf; menunggu verifikasi dr. Novia (Rule #39)."
              : `Status diperbarui oleh ${ctx.agentId} menjadi ${resolvedStatus}.`),
        });
        return {
          status: "accepted",
          mode: "file",
          taskId,
          requestedStatus,
          resolvedStatus,
          rule39Applied,
          note: formattedNote,
        };
      }

      return submitVaultTaskFeedback(ctx.config, {
        date: wibDate(now),
        taskId,
        status: requestedStatus,
        thirdPartyName,
        note,
        actorRole: bypassRule39 ? "DIRECTOR" : "STAFF",
        actorLabel: `${ctx.agentId} (via MCP)`,
        ...(requestId ? { requestId } : {}),
      });
    }

    case "baca_tugas": {
      const filter = typeof args.filter === "string" && (TASK_FILTERS as readonly string[]).includes(args.filter) ? args.filter : "semua";
      const instructions = await safeInstructions(ctx, now);
      const nowWib = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jakarta", dateStyle: "short", timeStyle: "short" })
        .format(now)
        .replace(" ", "T");
      const rows = instructions.filter((row) => {
        const rules = forRules(row);
        if (isFinal(rules)) return false;
        if (filter === "lewat_tenggat") return isOverdue(rules, nowWib);
        return filter === "semua" || reminderState(rules, now) !== "none" || row.status === "terkendala";
      });
      return { mode: ctx.mode, jumlah: rows.length, tugas: rows };
    }

    case "buat_arahan": {
      if (ctx.mode !== "director_session") {
        if (typeof args.itemId === "string" && isVaultTaskId(args.itemId)) {
          throw new McpToolError("Parameter 'itemId' tidak boleh berupa id tugas Task Vault; ubah status tugas lewat ubah_status_tugas.");
        }
        if (hasVaultTag(args.note) || hasVaultTag(args.itemTitle)) {
          throw new McpToolError("Catatan dari token tidak boleh memuat tag [STATUS:], [PIHAK3:], atau [EKSEKUTIF].");
        }
      }
      const requestId = requestIdFor(args, ctx);
      // A retry must rebuild the same row, so the generated item id comes from the request id when there is one.
      const generatedItemId = requestId ? `MCP-${canonicalHash(requestId).slice(0, 12)}` : `MCP-${Date.now()}`;
      const candidate = {
        reportDate: typeof args.reportDate === "string" && args.reportDate.trim() ? args.reportDate.trim() : wibDate(now),
        section: typeof args.section === "string" ? args.section : "umum",
        itemId: typeof args.itemId === "string" && args.itemId.trim() ? args.itemId.trim() : generatedItemId,
        itemTitle: args.itemTitle,
        urgent: typeof args.urgent === "boolean" ? args.urgent : false,
        action: args.action,
        deadline: args.deadline ?? null,
        pic: Array.isArray(args.pic) ? args.pic : [],
        // A non-Director note with a Task Vault tag was refused above.
        note: typeof args.note === "string" ? stripExecutiveTag(args.note) : "",
        decisionOptionId: null,
        decisionLabel: null,
        linkedId: null,
      };
      let parsed;
      try {
        parsed = parseInstructionInput(candidate);
      } catch {
        throw new McpToolError("Format arahan tidak valid.");
      }
      assertNoPhi(parsed);
      if (!ctx.config) {
        return {
          status: "accepted",
          mode: "file",
          instruction: {
            id: `IOC-FILE-${Date.now().toString().slice(-6)}`,
            ...parsed,
            status: "dibuat",
            history: [],
            createdAt: now.toISOString(),
          },
        };
      }
      const result = await ctx.config.store.call<{ instruction: Instruction; replayed: boolean }>(
        "create",
        {
          ...parsed,
          reviewerId: `${ctx.agentId} (MCP)`,
          key: requestId ? `mcp-instr-req-${requestId}` : `mcp-instr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          requestHash: canonicalHash(parsed),
        },
        "melinda_director_instructions"
      );
      return { status: "stored", ...result };
    }

    case "baca_morning_brief": {
      const date = resolveDate(args.date, now);
      return readMelindaBrief(date);
    }

    case "terbitkan_morning_brief": {
      const date = resolveDate(args.date, now);
      let payload;
      if (args.brief && typeof args.brief === "object") {
        try {
          payload = parseMelindaBrief(args.brief);
        } catch (error) {
          throw new McpToolError(error instanceof Error ? error.message : "Format Morning Brief tidak valid.");
        }
      } else {
        const instructions = await vaultInstructions(ctx, now);
        const snapRes = await readMedifySnapshot(date, now);
        const snapshot = snapRes.snapshot;
        const facts = snapshot ? detectFacts(snapshot) : [];
        payload = composeFullExecutiveBrief({
          date,
          snapshot,
          facts,
          narrative: null,
          instructions,
          roleId: "direktur",
          overrides: await readScheduleOverrides(ctx.config, date, "direktur"),
        });
      }
      assertNoPhi(payload);
      // The brief is stored under its own date, so that date must be the one the caller (and an approval) named.
      if (payload.dateIso !== date) throw new McpToolError(`Tanggal di isi Morning Brief (${String(payload.dateIso)}) berbeda dari tanggal ${date}.`);
      const docInput = {
        producerId: `mcp-${ctx.agentId.toLowerCase()}`,
        key: `mcp-brief-${date}-${canonicalHash(payload).slice(0, 16)}`,
        date: payload.dateIso,
        payload,
      };
      const receipt = ctx.config
        ? await submitDailyDocument(ctx.config, "management_brief", docInput)
        : await submitDailyDocumentFile("management_brief", docInput);
      return { status: "stored", receipt };
    }

    case "baca_warta": {
      const date = resolveDate(args.date, now);
      return readNewsEdition(date);
    }

    case "terbitkan_warta": {
      const date = resolveDate(args.date, now);
      let payload;
      if (args.edition && typeof args.edition === "object") {
        try {
          payload = parseNewsEdition(args.edition);
        } catch (error) {
          throw new McpToolError(error instanceof Error ? error.message : "Format Warta tidak valid.");
        }
      } else {
        const instructions = await vaultInstructions(ctx, now);
        const snapRes = await readMedifySnapshot(date, now);
        payload = composeNewsEdition({ date, snapshot: snapRes.snapshot, instructions, overrides: await readScheduleOverrides(ctx.config, date, "direktur") });
      }
      assertNoPhi(payload);
      if (payload.date !== date) throw new McpToolError(`Tanggal di isi Warta (${String(payload.date)}) berbeda dari tanggal ${date}.`);
      const docInput = {
        producerId: `mcp-${ctx.agentId.toLowerCase()}`,
        key: `mcp-news-${date}-${canonicalHash(payload).slice(0, 16)}`,
        date: payload.date,
        payload,
      };
      const receipt = ctx.config
        ? await submitDailyDocument(ctx.config, "news_edition", docInput)
        : await submitDailyDocumentFile("news_edition", docInput);
      return { status: "stored", receipt };
    }

    case "baca_medify": {
      const date = resolveDate(args.date, now);
      const result = await readMedifySnapshot(date, now);
      if (!result.snapshot) return { status: result.status, pesan: result.message };
      const sections = agentProfile(ctx.agentId)?.medifySections;
      if (sections) {
        const view = projectMedifyForAgent(result.snapshot, sections, result.receivedAt, now);
        // The publisher already scans the snapshot. Scan again after the cut, so a section this bot may see cannot leave with a patient identifier.
        assertNoPhi(view);
        return {
          status: result.status,
          receivedAt: result.receivedAt,
          ...(result.status === "previous" ? { tanggal_sumber: result.sourceDate } : {}),
          ...view,
        };
      }
      const { bed, outpatient, igd, inpatient, patients } = result.snapshot;
      const legacy = {
        status: result.status,
        receivedAt: result.receivedAt,
        bed: bed?.wards.map((w) => ({ ruang: w.ward, kelas: w.kelas, terisi: w.occupied, kapasitas: w.capacity })) ?? null,
        rawat_jalan_hari_ini: outpatient?.visitsToday ?? null,
        igd_hari_ini: igd?.visitsToday ?? null,
        diagnosis_igd_terbanyak: igd?.topDiagnoses.slice(0, 5) ?? null,
        rawat_inap_hari_terakhir: inpatient?.daily.at(-1) ?? null,
        rawat_inap_bulan_ini: inpatient?.monthly.at(-1) ?? null,
        pasien_terdaftar: patients?.total ?? null,
      };
      assertNoPhi(legacy);
      return legacy;
    }

    case "baca_handover":
      return readClinical("handover", args, ctx, now);
    case "baca_roster":
      return readClinical("roster", args, ctx, now);
    case "baca_insiden":
      return readClinical("insiden", args, ctx, now);

    case "usulkan_edit_dokumen": {
      // Only a token's call is queued for the Director; any other caller would get an answer with nothing stored.
      if (!tokenCaller(ctx)) throw new McpToolError("usulkan_edit_dokumen hanya untuk token agent; Direktur mengubah dokumen langsung di repo lewat pull request.");
      const doc = await proposalDocument(args, ctx);
      return {
        status: "disetujui",
        path: doc.path,
        pesan: "Usulan disetujui dan tersimpan di persetujuan Direktur. Dokumen belum berubah: perubahan diterapkan ke repo lewat pull request dan tampil setelah build berikutnya.",
      };
    }

    case "sinkronkan_halaman": {
      const date = resolveDate(args.date, now);
      const snapRes = await readMedifySnapshot(date, now);
      if (ctx.config) {
        return syncTodayAllPages(ctx.config, date, snapRes.snapshot);
      }
      const resolved = resolveVaultTasks([]);
      const { slots, tasks } = buildEnrichedScheduleForRole(date, "direktur", []);
      const facts = snapRes.snapshot ? detectFacts(snapRes.snapshot) : [];
      const brief = composeFullExecutiveBrief({
        date,
        snapshot: snapRes.snapshot,
        facts,
        narrative: null,
        instructions: [],
        roleId: "direktur",
      });
      const edition = composeNewsEdition({ date, snapshot: snapRes.snapshot, instructions: [] });

      let briefComposed = false;
      try {
        await submitDailyDocumentFile("management_brief", {
          producerId: `mcp-${ctx.agentId.toLowerCase()}`,
          key: `sync-brief-${date}-${canonicalHash(brief).slice(0, 16)}`,
          date,
          payload: brief,
        });
        briefComposed = true;
      } catch (error) {
        logError("mcp_sync_brief", error);
      }

      let newsComposed = false;
      try {
        await submitDailyDocumentFile("news_edition", {
          producerId: `mcp-${ctx.agentId.toLowerCase()}`,
          key: `sync-news-${date}-${canonicalHash(edition).slice(0, 16)}`,
          date,
          payload: edition,
        });
        newsComposed = true;
      } catch (error) {
        logError("mcp_sync_news", error);
      }

      const openTasks = tasks.filter((t) => t.status !== "selesai");
      return {
        mode: "file",
        date,
        scheduleCount: slots.length,
        openTasksCount: openTasks.length,
        thirdPartyCount: resolved.filter((t) => t.status === "pending_pihak_ketiga").length,
        waitingNoviaCount: openTasks.filter((t) => t.status === "menunggu_verifikasi_novia").length,
        briefComposed,
        newsComposed,
      };
    }

    default:
      throw new McpToolError(`Tool '${name}' tidak ditemukan.`);
  }
}
