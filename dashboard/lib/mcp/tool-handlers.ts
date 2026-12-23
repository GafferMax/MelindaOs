import { sharedRetriever } from "../ask/http";
import { composeFullExecutiveBrief } from "../composer/compose";
import { detectFacts } from "../composer/facts";
import { submitDailyDocument, submitDailyDocumentFile } from "../daily/daily-documents";
import { auditClinicalRead, listClinicalEntries } from "../clinical/clinical-store";
import type { ClinicalKind, StoredClinicalEntry } from "../clinical/clinical-types";
import { canonicalHash } from "../director/director-store";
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
import { agentMayUse, agentProfile, MEDIFY_SECTIONS, type McpToolName } from "./agents";
import { projectMedifyForAgent } from "./medify-view";
import { credentialOf, type McpAuthContext } from "./auth";
import {
  MCP_LOGO_URL,
  MCP_TOOLS,
  REQUEST_ID_PATTERN,
  STRUCTURAL_ROLE_IDS,
  TASK_FILTERS,
  VAULT_STATUS_VALUES,
} from "./tool-schemas";

export class McpToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpToolError";
  }
}

/** Fields baca_jadwal returns that the store manages itself, so a read item can be sent back as it is. */
const SCHEDULE_READ_ONLY_FIELDS = new Set(["id", "date", "position", "producer", "createdAt", "taskIds"]);

export function scheduleSubmission(args: Record<string, unknown>): ReturnType<typeof parseScheduleSubmission> {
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

export function resolveDate(raw: unknown, now: Date): string {
  if (typeof raw === "string" && raw.trim()) {
    const d = raw.trim();
    if (!validReportDate(d)) throw new McpToolError("Tanggal tidak valid. Gunakan format YYYY-MM-DD.");
    return d;
  }
  return wibDate(now);
}

export function assertNoPhi(payload: unknown): void {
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

export const tokenCaller = (ctx: McpAuthContext): boolean => ctx.mode === "agent_token";

/** Knowledge a token may never list, search or read; only the Director session (and local file mode) sees it. */
const TOKEN_HIDDEN_AUTHORITY = "L5_CLINICAL_ONLY";

/**
 * The documents this caller may see. A token never gets an L5_CLINICAL_ONLY document, not even its title.
 */
function visibleDocuments(docs: KnowledgeDocument[], ctx: McpAuthContext): KnowledgeDocument[] {
  return tokenCaller(ctx) ? docs.filter((doc) => doc.authorityLevel !== TOKEN_HIDDEN_AUTHORITY) : docs;
}

/**
 * The caller's request id, scoped to its agent so two agents never share one. Token callers must send one on every
 * write; the Director session and local file mode may still omit it.
 */
function requestIdPrefix(ctx: McpAuthContext): string {
  return `${credentialOf(ctx)}-`;
}

export function requestIdFor(args: Record<string, unknown>, ctx: McpAuthContext): string | null {
  if (args.request_id === undefined) {
    if (tokenCaller(ctx)) throw new McpToolError("Parameter 'request_id' wajib untuk token.");
    return null;
  }
  if (typeof args.request_id !== "string" || !REQUEST_ID_PATTERN.test(args.request_id)) {
    throw new McpToolError("Parameter 'request_id' harus 8–100 karakter: huruf, angka, titik, titik dua, garis bawah, atau tanda hubung.");
  }
  return `${requestIdPrefix(ctx)}${args.request_id}`;
}

export const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/;

/** Open and archived Task Vault ids: an arahan with one of them would rewrite that task's resolved state. */
export function isVaultTaskId(id: string): boolean {
  const value = id.trim();
  return [...VAULT_TASKS, ...COMPLETED_VAULT_TASKS].some((task) => task.id === value);
}

/**
 * Task Vault reads [STATUS:…], [PIHAK3:…] and [EKSEKUTIF] from a note. A non-Director note holding any of them, even
 * split by other text or hidden with format characters, is refused rather than stripped, so nesting cannot rebuild one.
 */
export function hasVaultTag(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const flat = value.replace(/\p{Cf}/gu, "").replace(/\s+/g, "").toUpperCase();
  return flat.includes("[STATUS:") || flat.includes("[PIHAK3:") || flat.includes("EKSEKUTIF]") || flat.includes("[EKSEKUTIF");
}

export const MAX_PROPOSAL_CHARS = 20_000;

export function knowledgeTarget(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
}

/** The proposed document, found the way baca_dokumen finds it: a hidden document answers exactly like a missing one. */
export async function proposalDocument(args: Record<string, unknown>, ctx: McpAuthContext): Promise<KnowledgeDocument> {
  const target = knowledgeTarget(args.path);
  const docs = visibleDocuments(await loadKnowledgeDocuments(), ctx);
  const doc = docs.find((d) => d.path === target || d.path === `knowledge/${target}`) ?? docs.find((d) => d.docId && d.docId.toLowerCase() === target.toLowerCase());
  if (!doc) throw new McpToolError(`Dokumen '${target}' tidak ditemukan di indeks knowledge APPROVED.`);
  return doc;
}

export async function runTool(tool: McpToolName, args: Record<string, unknown>, ctx: McpAuthContext, now: Date): Promise<unknown> {
  switch (tool) {
    case "agent_overview": {
      const allowedTools = MCP_TOOLS.filter((t) => agentMayUse(ctx.agentId, t.name)).map((t) => t.name);
      const profile = agentProfile(ctx.agentId);
      const caller = {
        status: "ok",
        accessLevel: profile?.label ?? null,
        iconUrl: MCP_LOGO_URL,
        mode: ctx.mode,
        callerAgent: ctx.agentId,
        ...(ctx.credentialLabel ? { namaToken: ctx.credentialLabel } : {}),
        allowedTools,
        toolCount: allowedTools.length,
        ...(agentMayUse(ctx.agentId, "baca_medify") ? { bagianMedify: MEDIFY_SECTIONS } : {}),
      };
      try {
        const data = await getDashboardData();
        return { ...caller, documentCount: data.documentCount, validation: data.validation };
      } catch (error) {
        logError("mcp_agent_overview_degraded", error);
        return { ...caller, knowledgeIndexAvailable: false, documentCount: 0 };
      }
    }

    case "daftar_dokumen": {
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

    case "cari_dokumen": {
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

    case "baca_dokumen": {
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

    case "baca_jadwal": {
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

    case "simpan_jadwal": {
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
      const view = projectMedifyForAgent(result.snapshot, MEDIFY_SECTIONS, result.receivedAt, now);
      // The publisher already scans the snapshot. Scan again after the cut, so no section can leave with a patient identifier.
      assertNoPhi(view);
      return {
        status: result.status,
        receivedAt: result.receivedAt,
        ...(result.status === "previous" ? { tanggal_sumber: result.sourceDate } : {}),
        ...view,
      };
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
      throw new McpToolError(`Tool '${tool}' tidak ditemukan.`);
  }
}
