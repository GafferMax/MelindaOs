import { DirectorStoreError } from "../director/director-store";
import { logError } from "../log";
import { VAULT_TASKS, type VaultTaskStatus } from "../work-schedule/task-vault";
import type { McpToolName } from "./agents";
import { credentialOf, type McpAuthContext } from "./auth";
import {
  approvalPayloadHash,
  completeApproval,
  CONSEQUENTIAL_TOOLS,
  consumeApproval,
  recordAudit,
  requestApproval,
  startApproval,
  type AuditEntry,
} from "./gate";
import {
  assertNoPhi,
  hasVaultTag,
  isVaultTaskId,
  knowledgeTarget,
  MAX_PROPOSAL_CHARS,
  McpToolError,
  proposalDocument,
  requestIdFor,
  resolveDate,
  runTool,
  SAFE_ID_PATTERN,
  scheduleSubmission,
} from "./tool-handlers";
import { UUID_PATTERN, VAULT_STATUS_VALUES } from "./tool-schemas";

/** The name the Director sees on an approval. */
function requesterLabel(ctx: McpAuthContext): string {
  return ctx.credentialLabel ? `${ctx.credentialLabel} (${credentialOf(ctx)})` : ctx.agentId;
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
export function outcomeOf(tool: McpToolName, output: unknown): { execution: "ok" | "partial" | "failed"; verification: "verified" | "unverified" | "not_applicable"; summary: Record<string, string> } {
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

export function mapStoreConflict(error: unknown, args: Record<string, unknown>): never {
  if (error instanceof DirectorStoreError && error.status === 409 && args.request_id !== undefined) {
    throw new McpToolError("request_id ini sudah dipakai untuk isi yang berbeda; kirim ulang dengan isi yang sama atau id baru.");
  }
  throw error;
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
export async function runApproved(tool: McpToolName, args: Record<string, unknown>, ctx: McpAuthContext, now: Date): Promise<unknown> {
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
  const binding = { requester: credentialOf(ctx), tool, resource, requestId, payloadHash: approvalPayloadHash(tool, args) };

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
