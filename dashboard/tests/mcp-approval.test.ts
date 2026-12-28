import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectorAuthConfiguration } from "@/lib/director/director-auth";
import { DirectorStoreError } from "@/lib/director/director-store";
import type { McpAuthContext } from "@/lib/mcp/auth";
import { decideApproval, type AgentApproval } from "@/lib/mcp/gate";
import { executeMcpTool } from "@/lib/mcp/tools";
import { syncTodayAllPages } from "@/lib/work-schedule/sync-and-feedback";
import { COMPLETED_VAULT_TASKS, VAULT_TASKS } from "@/lib/work-schedule/task-vault";

// A sync that reports a partial result, so the dispatcher's handling of a non-ok run can be checked without live data.
vi.mock("@/lib/work-schedule/sync-and-feedback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/work-schedule/sync-and-feedback")>()),
  syncTodayAllPages: vi.fn(async () => ({ outcome: "partial" })),
}));
// One indexed document for usulkan_edit_dokumen; nothing else in this file reads knowledge.
vi.mock("@/lib/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repository")>()),
  loadKnowledgeDocuments: async () => [{ path: "knowledge/01_HOSPITAL/sintetis/operasional.md", category: "A", title: "Operasional umum", docId: "OPS-1", domain: "Sintetis", department: "", lastReviewed: "", tags: [], searchableText: "operasional umum" }],
}));
vi.mock("@/lib/medify/medify-snapshot-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/medify/medify-snapshot-store")>()),
  readMedifySnapshot: vi.fn(async () => ({ snapshot: null })),
}));

/**
 * In-memory stand-in for `melinda_agent_gate` and the instruction store, enough to drive the dispatcher. The database
 * rules themselves (expiry, leases, self-approval, concurrency) are proven by supabase/tests/agent-gate.sql and
 * scripts/db-test-agent-gate.mjs against a real PostgreSQL.
 */
function gateStore(opts: { failCreates?: number; failAudit?: boolean; failOutcomeAudit?: boolean; failComplete?: boolean; pendingLimit?: number } = {}) {
  const approvals = new Map<string, AgentApproval>();
  const instructions = new Map<string, { hash: string; id: string }>();
  const audits: Record<string, unknown>[] = [];
  let creates = 0;
  let failuresLeft = opts.failCreates ?? 0;
  const binding = (a: AgentApproval, args: Record<string, unknown>) =>
    a.requester === args.requester && a.tool === args.tool && a.resource === args.resource && a.requestId === args.requestId && a.payloadHash === args.payloadHash;
  // Mirrors melinda_private.agent_run_state: finished in any epoch (ok, partial or failed), unsettled in this one; only a
  // refusal settles a start.
  const runState = (a: AgentApproval) => {
    const rows = audits.filter((row) => row.approvalId === a.id && row.authorization === "allowed");
    const run = (row: Record<string, unknown>) => (row.detail as { run?: string; epoch?: number } | undefined);
    const finished = rows.filter((row) => row.execution === "ok" || run(row)?.run === "final").map((row) => String(row.execution));
    if (finished.length) return finished.includes("ok") ? "ok" : finished.sort()[0];
    const epochRows = rows.filter((row) => run(row)?.epoch === a.epoch);
    const refused = epochRows.filter((row) => row.execution === "failed" && run(row)?.run === "refused").length;
    return epochRows.filter((row) => row.execution === "started").length > refused ? "unknown" : "clear";
  };
  // Every store call in order, so a test can check which write came first.
  const events: string[] = [];
  const config = {
    store: {
      call: async (command: string, args: Record<string, unknown>) => {
        events.push(command === "audit_write" ? `audit:${String(args.authorization)}/${String(args.execution)}` : command);
        switch (command) {
          case "audit_write":
            if (opts.failAudit) throw new DirectorStoreError(503, "unreachable");
            if (opts.failOutcomeAudit && args.authorization === "allowed") throw new DirectorStoreError(503, "unreachable");
            audits.push(args);
            return { audit: { id: audits.length } };
          case "audit_list":
            return { entries: audits.filter((row) => row.approvalId === args.id && (args.authorization === undefined || row.authorization === args.authorization)).slice(-Number(args.limit ?? 50)).map((row) => ({ authorization_result: row.authorization, execution_result: row.execution })) };
          case "approval_request": {
            const existing = [...approvals.values()].find((a) => a.requester === args.requester && a.requestId === args.requestId);
            if (existing) {
              if (!binding(existing, args)) throw new DirectorStoreError(409, "conflict");
              if (existing.status === "completed" && existing.outcome?.execution === "unknown") {
                const state = runState(existing);
                if (state !== "unknown" && state !== "clear") {
                  existing.outcome = { execution: state, source: "audit" };
                  return { approval: existing, replayed: true };
                }
                if (existing.epoch >= 20) throw new DirectorStoreError(503, "too_many_reopens");
                Object.assign(existing, { status: "pending", epoch: existing.epoch + 1, attempts: 0, decidedBy: null, outcome: { previous: "unknown" } });
                return { approval: existing, replayed: false, reopened: true };
              }
              return { approval: existing, replayed: true };
            }
            if (opts.pendingLimit !== undefined && [...approvals.values()].filter((a) => a.requester === args.requester && a.status === "pending").length >= opts.pendingLimit) {
              throw new DirectorStoreError(503, "too_many_pending");
            }
            const approval = { id: crypto.randomUUID(), requester: String(args.requester), tool: String(args.tool), resource: String(args.resource), requestId: String(args.requestId), payloadHash: String(args.payloadHash), summary: String(args.summary), args: args.args as Record<string, unknown>, attempts: 0, epoch: 0, status: "pending", expiresAt: "2099-01-01T00:00:00Z", decidedBy: null, decidedAt: null, consumedAt: null, completedAt: null, outcome: null, createdAt: "2026-11-16T00:00:00Z" } as AgentApproval;
            approvals.set(approval.id, approval);
            return { approval, replayed: false };
          }
          case "approval_decide": {
            const a = approvals.get(String(args.id));
            if (!a) throw new DirectorStoreError(404, "not_found");
            if (a.status !== "pending") throw new DirectorStoreError(409, "conflict");
            if (args.approver === a.requester) throw new DirectorStoreError(503, "self_approval");
            a.status = args.decision as AgentApproval["status"];
            a.decidedBy = String(args.approver);
            return { approval: a };
          }
          case "approval_consume": {
            const a = approvals.get(String(args.id));
            if (!a) throw new DirectorStoreError(404, "not_found");
            if (!binding(a, args)) throw new DirectorStoreError(503, "mismatch");
            if (a.status === "approved" || a.status === "failed") {
              a.status = "consumed";
              a.attempts += 1;
              return { consumed: true, approval: { ...a } };
            }
            return { consumed: false, approval: a };
          }
          case "approval_start": {
            // Mirrors the SQL: fence on attempt and epoch, read the approval's allowed rows, then write the start row.
            if (opts.failAudit) throw new DirectorStoreError(503, "unreachable");
            const a = approvals.get(String(args.id));
            if (!a) throw new DirectorStoreError(404, "not_found");
            if (a.status !== "consumed" || a.requestId !== args.requestId || a.attempts !== args.attempt || a.epoch !== args.epoch) return { state: "stale", approval: a };
            const state = runState(a);
            if (state !== "unknown" && state !== "clear") {
              Object.assign(a, { status: "completed", outcome: { execution: state, source: "audit" } });
              return { state: "done", approval: a };
            }
            if (state === "unknown") {
              Object.assign(a, { status: "completed", outcome: { execution: "unknown" } });
              return { state: "unknown", approval: a };
            }
            audits.push({ agentId: a.requester, authorization: "allowed", approvalId: a.id, requestId: a.requestId, tool: a.tool, execution: "started", detail: { stage: "start", epoch: a.epoch, attempt: a.attempts } });
            return { state: "start", approval: a };
          }
          case "approval_complete": {
            if (opts.failComplete) throw new DirectorStoreError(503, "unreachable");
            const a = approvals.get(String(args.id));
            if (!a || a.status !== "consumed" || a.attempts !== args.attempt || a.epoch !== args.epoch) throw new DirectorStoreError(409, "conflict");
            a.status = args.result as AgentApproval["status"];
            a.outcome = args.outcome as Record<string, unknown>;
            return { approval: a };
          }
          case "create": {
            if (failuresLeft > 0) {
              failuresLeft -= 1;
              throw new Error("synthetic store outage");
            }
            const key = String(args.key);
            const existing = instructions.get(key);
            if (existing) {
              if (existing.hash !== args.requestHash) throw new DirectorStoreError(409, "conflict");
              return { instruction: { id: existing.id, ...args, status: "dibuat", history: [], createdAt: "2026-11-16T00:00:00Z" }, replayed: true };
            }
            creates += 1;
            const id = `IOC-${creates}`;
            instructions.set(key, { hash: String(args.requestHash), id });
            return { instruction: { id, ...args, status: "dibuat", history: [], createdAt: "2026-11-16T00:00:00Z" }, replayed: false };
          }
          default:
            throw new Error(`unexpected command ${command}`);
        }
      },
    },
  } as unknown as DirectorAuthConfiguration;
  return { config, approvals, audits, events, creates: () => creates };
}

const now = new Date("2026-11-16T03:00:00Z");
const taskId = VAULT_TASKS[0].id;
type Pending = { status: string; approval_id: string };

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

describe("approval-gated MCP writes", () => {
  it("requires a request id from every token on a write", async () => {
    const { config } = gateStore();
    for (const ctx of [{ agentId: "evelyn", mode: "agent_token" }, { agentId: "director-legacy", mode: "master_token" }] as const) {
      await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan" }, { ...ctx, config }, now)).rejects.toThrow(/request_id/);
    }
    await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan", request_id: "short" }, { agentId: "evelyn", mode: "agent_token", config }, now)).rejects.toThrow(/request_id/);
  });

  it("runs nothing until the Director approves, then runs once and never again", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", catatan: "Vendor sudah konfirmasi", request_id: "grok-run-0001" };

    const pending = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    expect(pending.status).toBe("approval_required");
    expect(store.creates()).toBe(0);
    // Asking again with the same request returns the same approval, not a new one.
    expect(((await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending).approval_id).toBe(pending.approval_id);
    expect(store.approvals.size).toBe(1);

    // Before a decision the approval cannot run.
    const early = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id: pending.approval_id }, ctx, now)) as { status: string };
    expect(early.status).toBe("pending");
    expect(store.creates()).toBe(0);

    await decideApproval(store.config, pending.approval_id, "director:qa", "approved");
    const ran = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id: pending.approval_id }, ctx, now)) as { instructionId: string; resolvedStatus: string };
    expect(ran.instructionId).toBe("IOC-1");
    expect(store.creates()).toBe(1);

    const replay = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id: pending.approval_id }, ctx, now)) as { status: string };
    expect(replay.status).toBe("sudah_dijalankan");
    expect(store.creates()).toBe(1);

    // The run is preceded by a required "start" row and followed by its outcome row.
    expect(store.audits.map((row) => row.authorization)).toEqual(["approval_required", "approval_required", "denied", "allowed", "allowed", "denied"]);
    expect(store.audits[3]).toMatchObject({ execution: "started", detail: { stage: "start" } });
    expect(store.audits[4]).toMatchObject({ agentId: "alice", tool: "ubah_status_tugas", approvalId: pending.approval_id, execution: "ok", verification: "verified", resource: `task:${taskId}`, domain: "rsia-melinda" });
    for (const row of store.audits) expect(JSON.stringify(row)).not.toContain("Vendor sudah konfirmasi");
  });

  it("refuses an approval used with another payload, tool, task, request or agent", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "atlas-req-0001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");

    for (const [caller, changed] of [
      [ctx, { ...args, status: "butuh_keputusan_direktur" }],
      [ctx, { ...args, catatan: "tambahan" }],
      [ctx, { ...args, task_id: VAULT_TASKS[1].id }],
      [ctx, { ...args, request_id: "atlas-req-0002" }],
      [{ ...ctx, agentId: "alice" } as McpAuthContext, args],
    ] as const) {
      await expect(executeMcpTool("ubah_status_tugas", { ...changed, approval_id }, caller, now)).rejects.toThrow(/tidak cocok/);
    }
    expect(store.creates()).toBe(0);
    // The untouched request still runs.
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now);
    expect(store.creates()).toBe(1);
  });

  it("does not run a rejected approval", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "director-legacy", mode: "master_token", config: store.config };
    const args = { itemTitle: "Tindak lanjut sintetis", action: "assign", pic: ["Staf"], request_id: "arahan-req-0001" };
    const { approval_id } = (await executeMcpTool("buat_arahan", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "rejected");
    expect(((await executeMcpTool("buat_arahan", { ...args, approval_id }, ctx, now)) as { status: string }).status).toBe("rejected");
    expect(store.creates()).toBe(0);
  });

  it("keeps Rule #39 for an approved agent request", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "selesai", bypass_rule39: true, request_id: "grok-rule39-01" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    const ran = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)) as { resolvedStatus: string };
    expect(ran.resolvedStatus).toBe("menunggu_verifikasi_novia");
  });

  it("closes a run whose error leaves the write unknown, and reopens it for a new decision under the same request", async () => {
    const store = gateStore({ failCreates: 1 });
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-retry-0001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    // A store error may come after the write committed, so it is never retried under this approval.
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).rejects.toThrow(/tidak diketahui/);
    expect(store.approvals.get(approval_id)).toMatchObject({ status: "completed", outcome: { execution: "unknown" } });
    expect(((await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)) as { status: string }).status).toBe("hasil_tidak_diketahui");
    // The same request asks again: the approval reopens and needs the Director once more.
    const again = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    expect(again).toMatchObject({ status: "approval_required", approval_id });
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).resolves.toMatchObject({ status: "pending" });
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now);
    expect(store.approvals.get(approval_id)).toMatchObject({ status: "completed", epoch: 1 });
    expect(store.creates()).toBe(1);
  });

  it("does not rerun an unknown-outcome error whose completion was lost", async () => {
    const opts = { failCreates: 1, failComplete: true };
    const store = gateStore(opts);
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-lost-unk-01" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).rejects.toThrow(/tidak diketahui/);
    // The completion never landed; once the lease is over the database lets the run be taken again.
    opts.failComplete = false;
    store.approvals.get(approval_id)!.status = "failed";
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).rejects.toThrow(/tidak diketahui/);
    expect(store.creates()).toBe(0);
    expect(store.approvals.get(approval_id)).toMatchObject({ status: "completed", outcome: { execution: "unknown" } });
  });

  it("does not repeat a write that landed before an unknown close", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-landed-001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now);
    expect(store.creates()).toBe(1);
    // Pretend the outcome was lost: closed as unknown. The audit already holds the ok row, so asking again does not reopen.
    Object.assign(store.approvals.get(approval_id)!, { status: "completed", outcome: { execution: "unknown" } });
    await expect(executeMcpTool("ubah_status_tugas", args, ctx, now)).resolves.toMatchObject({ status: "sudah_dijalankan", approval_id });
    expect(store.approvals.get(approval_id)).toMatchObject({ status: "completed", epoch: 0, outcome: { execution: "ok", source: "audit" } });
    expect(store.creates()).toBe(1);
  });

  it("does not run again in a reopened epoch when the earlier run's ok row lands late", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-late-ok-01" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    // Closed as unknown with nothing in the audit yet, then reopened and approved again.
    Object.assign(store.approvals.get(approval_id)!, { status: "completed", outcome: { execution: "unknown" } });
    await executeMcpTool("ubah_status_tugas", args, ctx, now);
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    // The slow epoch-0 run finishes now and writes its ok row.
    store.audits.push({ authorization: "allowed", approvalId: approval_id, execution: "ok", detail: { epoch: 0 } });
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).resolves.toMatchObject({ status: "sudah_dijalankan" });
    expect(store.creates()).toBe(0);
  });

  it("writes the ok row before the completion, so a lost completion never leads to a rerun", async () => {
    const opts = { failComplete: true };
    const store = gateStore(opts);
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-okfirst-01" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).resolves.toMatchObject({ peringatan: expect.stringMatching(/Jangan panggil ulang/) });
    // The ok row is written before the first completion attempt, and the lost completion leaves a marker for operations.
    const okEvent = store.events.indexOf("audit:allowed/ok");
    expect(okEvent).toBeGreaterThan(-1);
    expect(okEvent).toBeLessThan(store.events.indexOf("approval_complete"));
    expect(store.audits.at(-1)).toMatchObject({ authorization: "denied", detail: { reason: "completion_unrecorded" } });
    // The lease runs out; the retake finds the ok row and does not run.
    opts.failComplete = false;
    store.approvals.get(approval_id)!.status = "failed";
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).resolves.toMatchObject({ status: "sudah_dijalankan" });
    expect(store.creates()).toBe(1);
  });

  it("answers a hard error when a run's write landed but neither its ok row nor its completion was recorded", async () => {
    const store = gateStore({ failComplete: true, failOutcomeAudit: true });
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-unrec-0001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).rejects.toThrow(/tidak dapat dicatat.*jangan kirim request_id baru/);
    expect(store.creates()).toBe(1);
  });

  it("answers a replay by the approval's state: approved, running or lapsed", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-replay-0001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    const a = store.approvals.get(approval_id)!;
    a.status = "approved";
    await expect(executeMcpTool("ubah_status_tugas", args, ctx, now)).resolves.toMatchObject({ status: "disetujui", pesan: expect.stringMatching(/approval_id/) });
    a.status = "consumed";
    await expect(executeMcpTool("ubah_status_tugas", args, ctx, now)).resolves.toMatchObject({ status: "sedang_berjalan", pesan: expect.stringMatching(/Jangan panggil ulang/) });
    a.status = "expired";
    await expect(executeMcpTool("ubah_status_tugas", args, ctx, now)).resolves.toMatchObject({ status: "kedaluwarsa", pesan: expect.stringMatching(/tanpa dijalankan/) });
    expect(store.creates()).toBe(0);
  });

  it("tells the agent that a rejected request is final, also after a reopen", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-reject-001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    Object.assign(store.approvals.get(approval_id)!, { status: "completed", outcome: { execution: "unknown" } });
    await executeMcpTool("ubah_status_tugas", args, ctx, now);
    await decideApproval(store.config, approval_id, "director:qa", "rejected");
    await expect(executeMcpTool("ubah_status_tugas", args, ctx, now)).resolves.toMatchObject({ status: "ditolak", approval_id, pesan: expect.stringMatching(/Direktur menolak/) });
    expect(store.approvals.get(approval_id)).toMatchObject({ status: "rejected", epoch: 1 });
    expect(store.creates()).toBe(0);
  });

  it("stops reopening after twenty epochs with a clear message", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "grok-epoch-cap1" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    Object.assign(store.approvals.get(approval_id)!, { status: "completed", epoch: 20, outcome: { execution: "unknown" } });
    await expect(executeMcpTool("ubah_status_tugas", args, ctx, now)).rejects.toThrow(/terlalu sering/);
  });

  it("closes a partial sync as final and never reruns it, even when its completion is lost", async () => {
    const opts = { failComplete: true };
    const store = gateStore(opts);
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const args = { request_id: "grok-sync-part-01" };
    const { approval_id } = (await executeMcpTool("sinkronkan_halaman", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    await expect(executeMcpTool("sinkronkan_halaman", { ...args, approval_id }, ctx, now)).resolves.toMatchObject({ outcome: "partial" });
    expect(syncTodayAllPages).toHaveBeenCalledTimes(1);
    expect(store.audits.find((row) => row.execution === "partial")).toMatchObject({ detail: { run: "final", epoch: 0 } });
    // The completion never landed; once the lease is over the database lets the run be taken again, and it finds the final row.
    opts.failComplete = false;
    store.approvals.get(approval_id)!.status = "failed";
    await expect(executeMcpTool("sinkronkan_halaman", { ...args, approval_id }, ctx, now)).resolves.toMatchObject({ status: "sudah_dijalankan" });
    expect(syncTodayAllPages).toHaveBeenCalledTimes(1);
    // Recorded as the partial run it was, not as ok.
    expect(store.approvals.get(approval_id)).toMatchObject({ status: "completed", outcome: { execution: "partial", source: "audit" } });
  });

  it("does not let a run that lost its attempt start or complete", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "atlas-fence-001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    const a = store.approvals.get(approval_id)!;
    a.status = "consumed";
    a.attempts = 2;
    await expect(store.config.store.call("approval_start", { id: approval_id, requestId: a.requestId, attempt: 1 }, "melinda_agent_gate")).resolves.toMatchObject({ state: "stale" });
    await expect(store.config.store.call("approval_complete", { id: approval_id, requestId: a.requestId, attempt: 1, result: "completed", outcome: {} }, "melinda_agent_gate")).rejects.toThrow();
  });

  it("handles 100 mixed requests with duplicates and injected failures without a duplicate row", async () => {
    const store = gateStore({ failCreates: 7 });
    const agents: McpAuthContext[] = [
      { agentId: "evelyn", mode: "agent_token", config: store.config },
      { agentId: "alice", mode: "agent_token", config: store.config },
    ];
    const requests = Array.from({ length: 100 }, (_, i) => ({ ctx: agents[i % 2], args: { task_id: taskId, status: "berjalan", catatan: "Sintetis", request_id: `mixed-req-${String(i % 30).padStart(4, "0")}` } }));
    const pending = await Promise.all(requests.map(({ ctx, args }) => executeMcpTool("ubah_status_tugas", args, ctx, now) as Promise<Pending>));
    const distinct = new Set(requests.map(({ ctx, args }) => `${ctx.agentId}-${args.request_id}`)).size;
    expect(store.approvals.size).toBe(distinct);
    for (const approval of store.approvals.values()) await decideApproval(store.config, approval.id, "director:qa", "approved");

    // Every request runs once; an injected failure closes its approval as unknown, the same request reopens it, the
    // Director approves again and it runs. Each approval stores at most one instruction.
    const runAll = () => Promise.allSettled(requests.map(({ ctx, args }, i) => executeMcpTool("ubah_status_tugas", { ...args, approval_id: pending[i].approval_id }, ctx, now)));
    await runAll();
    const unknown = [...store.approvals.values()].filter((approval) => approval.outcome?.execution === "unknown");
    expect(unknown.length).toBeGreaterThan(0);
    await Promise.all(requests.map(({ ctx, args }) => executeMcpTool("ubah_status_tugas", args, ctx, now)));
    for (const approval of store.approvals.values()) if (approval.status === "pending") await decideApproval(store.config, approval.id, "director:qa", "approved");
    await runAll();
    const unfinished = [...store.approvals.values()].filter((approval) => !(approval.status === "completed" && approval.outcome?.execution === "ok"));
    expect(unfinished.map(({ requestId, status, epoch, attempts, outcome }) => ({ requestId, status, epoch, attempts, outcome }))).toEqual([]);
    expect(store.creates()).toBe(distinct);
  });

  it("asks for an approval for sinkronkan_halaman and binds it to the resolved date", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    const pending = (await executeMcpTool("sinkronkan_halaman", { request_id: "grok-sync-0001" }, ctx, now)) as Pending;
    expect(pending.status).toBe("approval_required");
    expect(store.approvals.get(pending.approval_id)?.resource).toBe("sinkron:2026-11-16");
    await decideApproval(store.config, pending.approval_id, "director:qa", "approved");
    // The same request a day later names another date, so the approval does not cover it.
    await expect(executeMcpTool("sinkronkan_halaman", { request_id: "grok-sync-0001", approval_id: pending.approval_id }, ctx, new Date("2026-11-17T03:00:00Z"))).rejects.toThrow(/tidak cocok/);
  });

  it("runs an approved document proposal once, keeps its text, and changes nothing else", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "company-docs", mode: "agent_token", config: store.config };
    const args = { path: "knowledge/01_HOSPITAL/sintetis/operasional.md", teks_usulan: "Jam layanan 07.00-21.00 WIB.", alasan: "Jam berubah.", request_id: "docs-edit-0001" };
    const pending = (await executeMcpTool("usulkan_edit_dokumen", args, ctx, now)) as Pending;
    expect(pending.status).toBe("approval_required");
    await decideApproval(store.config, pending.approval_id, "director:qa", "approved");
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...args, approval_id: pending.approval_id }, ctx, now)).resolves.toMatchObject({ status: "disetujui", path: args.path });
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...args, approval_id: pending.approval_id }, ctx, now)).resolves.toMatchObject({ status: "sudah_dijalankan" });
    const approval = store.approvals.get(pending.approval_id);
    expect(approval?.status).toBe("completed");
    expect(approval?.args).toMatchObject({ teks_usulan: args.teks_usulan });
  });

  it("runs a full-access token's write at once, between a start and an outcome audit row", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "activepieces", mode: "agent_token", credential: "activepieces", config: store.config };
    const args = { itemTitle: "Arahan sintetis", action: "assign", pic: ["Staf"], request_id: "flow-run-0001" };
    await expect(executeMcpTool("buat_arahan", args, ctx, now)).resolves.toMatchObject({ status: "stored", replayed: false });
    expect(store.approvals.size).toBe(0);
    expect(store.events).toEqual(["audit:allowed/started", "create", "audit:allowed/ok"]);
    expect(store.audits[1]).toMatchObject({ agentId: "activepieces", tool: "buat_arahan", requestId: "activepieces-flow-run-0001" });
    // A retried flow run answers with the first row; the same id with other content is refused.
    await expect(executeMcpTool("buat_arahan", { ...args, approval_id: "" }, ctx, now)).resolves.toMatchObject({ replayed: true });
    await expect(executeMcpTool("buat_arahan", { ...args, itemTitle: "Lain" }, ctx, now)).rejects.toThrow(/request_id ini sudah dipakai/);
    expect(store.creates()).toBe(1);
  });

  it("keeps the other guards on a full-access token", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "activepieces", mode: "agent_token", config: store.config };
    await expect(executeMcpTool("buat_arahan", { itemTitle: "Arahan", action: "assign", pic: ["Staf"] }, ctx, now)).rejects.toThrow(/request_id/);
    await expect(executeMcpTool("buat_arahan", { itemTitle: "Arahan", action: "assign", note: "[EKSEKUTIF] tutup", pic: ["Staf"], request_id: "flow-run-0002" }, ctx, now)).rejects.toThrow(/EKSEKUTIF/);
    await expect(executeMcpTool("buat_arahan", { itemTitle: "Hubungi pasien NIK 3571\u200b012345678901", action: "assign", pic: ["Staf"], request_id: "flow-run-0003" }, ctx, now)).rejects.toThrow(/data pasien/);
    const proposal = { path: "knowledge/01_HOSPITAL/sintetis/operasional.md", teks_usulan: "Isi", alasan: "Uji", request_id: "flow-run-0004" };
    await expect(executeMcpTool("usulkan_edit_dokumen", proposal, ctx, now)).resolves.toMatchObject({ status: "approval_required" });
    expect(store.creates()).toBe(0);
  });

  it("does not run a full-access write whose audit row cannot be written", async () => {
    const store = gateStore({ failAudit: true });
    const ctx: McpAuthContext = { agentId: "activepieces", mode: "agent_token", config: store.config };
    await expect(executeMcpTool("buat_arahan", { itemTitle: "Arahan", action: "assign", pic: ["Staf"], request_id: "flow-run-0005" }, ctx, now)).rejects.toThrow(/Jejak audit/);
    expect(store.creates()).toBe(0);
  });

  it("lets the Director session write directly and still audits it", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "director", mode: "director_session", config: store.config };
    await executeMcpTool("buat_arahan", { itemTitle: "Arahan sintetis", action: "assign", pic: ["Staf"] }, ctx, now);
    expect(store.creates()).toBe(1);
    expect(store.approvals.size).toBe(0);
    expect(store.audits.at(-1)).toMatchObject({ agentId: "director", authMode: "director_session", tool: "buat_arahan", authorization: "allowed", execution: "ok" });
  });

  it.each([
    ["an unknown task", "ubah_status_tugas", { task_id: "TIDAK-ADA", status: "berjalan" }],
    ["an unknown status", "ubah_status_tugas", { task_id: taskId, status: "hapus" }],
    ["an itemId with markup", "buat_arahan", { itemTitle: "Arahan", itemId: "<script>" }],
    ["a missing title", "buat_arahan", { action: "assign" }],
    ["a malformed date", "sinkronkan_halaman", { date: "16-11-2026" }],
    ["an invalid schedule", "simpan_jadwal", { date: "2026-11-16", items: [{ start: "25:99" }] }],
    ["a patient identifier", "ubah_status_tugas", { task_id: taskId, status: "berjalan", catatan: "Ny. Sintetis RM 123456" }],
  ])("queues no approval for %s", async (_label, tool, args) => {
    const store = gateStore();
    await expect(executeMcpTool(tool, { ...args, request_id: "atlas-invalid-01" }, { agentId: "director-legacy", mode: "master_token", config: store.config }, now)).rejects.toThrow();
    expect(store.approvals.size).toBe(0);
  });

  it("shows the Director what will change, without the patient guard being skipped", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "director-legacy", mode: "master_token", config: store.config };
    await executeMcpTool("buat_arahan", { itemTitle: "Rapat mutu bulanan", action: "assign", request_id: "legacy-arahan-01" }, ctx, now);
    await executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "selesai", request_id: "legacy-status-01" }, ctx, now);
    const summaries = [...store.approvals.values()].map((a) => a.summary);
    expect(summaries[0]).toContain("Rapat mutu bulanan");
    expect(summaries[1]).toContain(VAULT_TASKS[0].title.slice(0, 40));
    expect(summaries[1]).toContain("selesai");
  });

  it("gives a legacy context without a credential the shared token's request id prefix", async () => {
    const store = gateStore();
    const noCredential: McpAuthContext = { agentId: "director-legacy", mode: "master_token", config: store.config };
    await executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan", request_id: "no-cred-req-01" }, noCredential, now);
    expect([...store.approvals.values()].map((a) => a.requestId)).toEqual(["director-legacy-no-cred-req-01"]);
  });

  it("keeps two legacy bot tokens apart: the same request id is two approvals, and one bot cannot run the other's", async () => {
    const store = gateStore();
    const katt: McpAuthContext = { agentId: "director-legacy", mode: "master_token", credential: "katt", config: store.config };
    const openbot: McpAuthContext = { agentId: "director-legacy", mode: "master_token", credential: "openbot", config: store.config };
    const shared: McpAuthContext = { agentId: "director-legacy", mode: "master_token", credential: "shared", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "bot-same-req-01" };
    const first = (await executeMcpTool("ubah_status_tugas", args, katt, now)) as Pending;
    const second = (await executeMcpTool("ubah_status_tugas", args, openbot, now)) as Pending;
    await executeMcpTool("ubah_status_tugas", args, shared, now);
    expect(first.approval_id).not.toBe(second.approval_id);
    expect([...store.approvals.values()].map((a) => a.requestId).sort()).toEqual([
      "director-legacy-bot-same-req-01",
      "director-legacy.katt_bot-same-req-01",
      "director-legacy.openbot_bot-same-req-01",
    ]);
    expect(store.approvals.get(first.approval_id)?.summary).toMatch(/^director-legacy \(bot katt\): /);
    const sharedApproval = [...store.approvals.values()].find((a) => a.requestId === "director-legacy-bot-same-req-01")!;
    expect(sharedApproval.summary).toMatch(/^director-legacy \(shared\): /);
    await decideApproval(store.config, first.approval_id, "director:qa", "approved");
    await decideApproval(store.config, sharedApproval.id, "director:qa", "approved");
    // Neither another bot nor the shared token can run a bot's approval, and a bot cannot run the shared token's.
    for (const [caller, id] of [[openbot, first.approval_id], [shared, first.approval_id], [katt, sharedApproval.id]] as const) {
      await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id: id }, caller, now)).rejects.toThrow(/tidak cocok|mismatch|tidak sesuai/i);
    }
    expect(store.creates()).toBe(0);
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id: first.approval_id }, katt, now);
    expect(store.creates()).toBe(1);
  });

  it("runs the arguments the Director reviewed, as of the moment they were requested", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "atlas-stored-01" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    expect(store.approvals.get(approval_id)?.args).toEqual(args);
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    // Run the next day: the stored request time decides the report date, not the call time.
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, new Date("2026-11-17T03:00:00Z"));
    expect(store.creates()).toBe(1);
  });

  it("refuses a token Morning Brief or Warta without the content the Director must see", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "director-legacy", mode: "master_token", config: store.config };
    for (const tool of ["terbitkan_morning_brief", "terbitkan_warta"]) {
      await expect(executeMcpTool(tool, { date: "2026-11-16", request_id: `legacy-${tool}` }, ctx, now)).rejects.toThrow(/wajib dikirim lengkap/);
    }
    expect(store.approvals.size).toBe(0);
  });

  it("refuses a Task Vault id as an arahan item", async () => {
    const store = gateStore();
    await expect(executeMcpTool("buat_arahan", { itemTitle: "Selesai", itemId: taskId, request_id: "legacy-vault-01" }, { agentId: "director-legacy", mode: "master_token", config: store.config }, now)).rejects.toThrow(/Task Vault/);
    expect(store.approvals.size).toBe(0);
  });

  it("audits a refusal that happens before any approval exists", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "alice", mode: "agent_token", config: store.config };
    await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan" }, ctx, now)).rejects.toThrow(/request_id/);
    await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan", catatan: "Ny. Sintetis RM 123456", request_id: "grok-phi-0001" }, ctx, now)).rejects.toThrow();
    expect(store.audits).toHaveLength(2);
    for (const row of store.audits) {
      expect(row).toMatchObject({ authorization: "denied", execution: "not_run", detail: { reason: "rejected" } });
      expect(JSON.stringify(row)).not.toContain("123456");
    }
  });

  it("does not run when the audit row cannot be written", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "atlas-audit-01" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    const broken = gateStore({ failAudit: true });
    broken.approvals.set(approval_id, store.approvals.get(approval_id)!);
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, { ...ctx, config: broken.config }, now)).rejects.toThrow(/audit/);
    expect(broken.creates()).toBe(0);
    expect(broken.approvals.get(approval_id)?.status).toBe("failed");
  });

  it("tells the agent not to retry when the completion could not be recorded", async () => {
    const store = gateStore({ failComplete: true });
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "atlas-complete-1" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    const ran = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)) as { peringatan?: string };
    expect(ran.peringatan).toMatch(/Jangan panggil ulang/);
    // The ok row is written before the completion, so the run is on record even though the completion is not.
    expect(store.audits.find((row) => row.execution === "ok")).toMatchObject({ authorization: "allowed", approvalId: approval_id });
  });

  it("does not run twice when a retake follows a run whose completion was lost", async () => {
    const opts = { failComplete: true };
    const store = gateStore(opts);
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "atlas-retake-01" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now);
    expect(store.creates()).toBe(1);
    // The lease ran out with the approval still open, so the database lets the run be taken again.
    opts.failComplete = false;
    // Retries during the lease are refused and audited; there are more of them than one audit page holds.
    for (let i = 0; i < 250; i += 1) store.audits.push({ authorization: "denied", approvalId: approval_id, execution: "not_run" });
    store.approvals.get(approval_id)!.status = "failed";
    const again = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)) as { status: string };
    expect(again.status).toBe("sudah_dijalankan");
    expect(store.creates()).toBe(1);
    expect(store.approvals.get(approval_id)?.status).toBe("completed");
  });

  it("refuses to rerun a start that left no outcome", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const args = { task_id: taskId, status: "berjalan", request_id: "atlas-crash-001" };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx, now)) as Pending;
    await decideApproval(store.config, approval_id, "director:qa", "approved");
    // A process that died after its start row: the row is there, the outcome is not.
    store.audits.push({ authorization: "allowed", approvalId: approval_id, execution: "started", detail: { epoch: 0 } });
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx, now)).rejects.toThrow(/tidak diketahui/);
    expect(store.creates()).toBe(0);
    expect(store.approvals.get(approval_id)).toMatchObject({ status: "completed", outcome: { execution: "unknown" } });
    expect(store.audits.at(-1)).toMatchObject({ authorization: "denied", detail: { reason: "outcome_unknown" } });
  });

  it("refuses brief or edition content dated for another day than the approval", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "director-legacy", mode: "master_token", config: store.config };
    await expect(executeMcpTool("terbitkan_warta", { date: "2026-11-17", edition: { date: "2026-11-16" }, request_id: "atlas-warta-date" }, ctx, now)).rejects.toThrow(/harus sama dengan tanggal 2026-11-17/);
    await expect(executeMcpTool("terbitkan_morning_brief", { date: "2026-11-17", brief: { dateIso: "2026-11-16" }, request_id: "atlas-brief-date" }, ctx, now)).rejects.toThrow(/harus sama dengan tanggal 2026-11-17/);
    expect(store.approvals.size).toBe(0);
  });

  it("refuses an archived Task Vault id and a nested vault tag before any approval", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "director-legacy", mode: "master_token", config: store.config };
    await expect(executeMcpTool("buat_arahan", { itemTitle: "Tutup", itemId: COMPLETED_VAULT_TASKS[0].id, request_id: "atlas-hist-0001" }, ctx, now)).rejects.toThrow(/Task Vault/);
    await expect(executeMcpTool("buat_arahan", { itemTitle: "Tutup", itemId: "ARAHAN-QA-02", note: "[STAT[STATUS:x]US:selesai]", request_id: "atlas-nested-01" }, ctx, now)).rejects.toThrow();
    await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan", catatan: "[EKS[EKSEKUTIF]EKUTIF]", request_id: "legacy-forge-001" }, ctx, now)).rejects.toThrow(/tag/);
    await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan", pihak_ketiga: "[PIHAK3:Fake]", request_id: "legacy-forge-002" }, ctx, now)).rejects.toThrow(/tag/);
    expect(store.approvals.size).toBe(0);
  });

  it("never reads the digits of a server-issued approval id as a patient identifier", async () => {
    const store = gateStore();
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: store.config };
    const digits = "35780112-3456-4789-8012-345678901234";
    await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan", request_id: "atlas-uuid-0001", approval_id: digits }, ctx, now)).rejects.toThrow(/tidak cocok/);
  });

  it("explains a full approval queue", async () => {
    const store = gateStore({ pendingLimit: 0 });
    await expect(executeMcpTool("ubah_status_tugas", { task_id: taskId, status: "berjalan", request_id: "atlas-queue-001" }, { agentId: "evelyn", mode: "agent_token", config: store.config }, now)).rejects.toThrow(/20 permintaan/);
  });

  it("never writes an unsafe unknown tool name to the audit", async () => {
    const store = gateStore();
    await expect(executeMcpTool("hapus <b>semua</b>", {}, { agentId: "katt", mode: "agent_token", config: store.config }, now)).rejects.toThrow(/tidak ditemukan/);
    expect(store.audits[0].tool).toBe("hapus??b?semua??b?");
  });
});
