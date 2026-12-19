import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectorAuthConfiguration } from "@/lib/director/director-auth";
import { DirectorStoreError } from "@/lib/director/director-store";
import type { McpAuthContext } from "@/lib/mcp/auth";
import { decideApproval } from "@/lib/mcp/gate";
import { executeMcpTool } from "@/lib/mcp/tools";
import { VAULT_TASKS } from "@/lib/work-schedule/task-vault";

/**
 * The MCP dispatcher against the real `melinda_agent_gate` and instruction RPCs, as `service_role`, on a disposable
 * PostgreSQL that has every migration applied. Runs only when MELINDAOS_QA_DATABASE_URL names such a database.
 */
const databaseUrl = process.env.MELINDAOS_QA_DATABASE_URL ?? "";
const enabled = Boolean(databaseUrl) && !/(?:prod|production|supabase\.co)/i.test(databaseUrl);

function psql(sql: string, asServiceRole = true): Promise<string> {
  const commands = asServiceRole ? ["-c", "set role service_role", "-c", sql] : ["-c", sql];
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PSQL || "psql", ["--no-psqlrc", "-q", "-At", "--set=ON_ERROR_STOP=1", ...commands, databaseUrl], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim()))));
  });
}

/** Same contract as SupabaseDirectorStore.call: an errorCode answer becomes a DirectorStoreError. */
const config = {
  store: {
    call: async (command: string, args: Record<string, unknown>, rpc = "melinda_director") => {
      if (!/^[a-z_]+$/.test(rpc) || !/^[a-z_]+$/.test(command)) throw new Error("bad name");
      const result = JSON.parse(await psql(`select public.${rpc}('${command}', '${JSON.stringify(args).replaceAll("'", "''")}'::jsonb)`)) as Record<string, unknown>;
      if ("errorCode" in result) {
        const code = String(result.errorCode);
        throw new DirectorStoreError(code === "conflict" ? 409 : code === "not_found" ? 404 : 503, code);
      }
      return result;
    },
  },
} as unknown as DirectorAuthConfiguration;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

describe.skipIf(!enabled)("MCP dispatcher on a real database", () => {
  it("requests, waits for the Director, runs once, refuses a replay and audits every step", async () => {
    // Letters only after the prefix: a long digit run would be read as a NIK by the patient-data guard.
    const requestId = `qa-run-${randomUUID().replace(/[^a-f]/g, "").slice(0, 16)}`;
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config };
    const args = { task_id: VAULT_TASKS[0].id, status: "berjalan", request_id: requestId };

    const pending = (await executeMcpTool("ubah_status_tugas", args, ctx)) as { status: string; approval_id: string };
    expect(pending.status).toBe("approval_required");
    const early = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id: pending.approval_id }, ctx)) as { status: string };
    expect(early.status).toBe("pending");

    await expect(decideApproval(config, pending.approval_id, "evelyn", "approved")).rejects.toMatchObject({ code: "self_approval" });
    await decideApproval(config, pending.approval_id, "director:qa", "approved");

    await expect(executeMcpTool("ubah_status_tugas", { ...args, status: "selesai", approval_id: pending.approval_id }, ctx)).rejects.toThrow(/tidak cocok/);
    const ran = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id: pending.approval_id }, ctx)) as { instructionId: string };
    expect(ran.instructionId).toBeTruthy();
    const replay = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id: pending.approval_id }, ctx)) as { status: string };
    expect(replay.status).toBe("sudah_dijalankan");

    const fullId = `evelyn-${requestId}`;
    const status = await psql(`select status from melinda_private.agent_approvals where id = '${pending.approval_id}'`, false);
    expect(status).toBe("completed");
    const rows = (await psql(`select authorization_result || '/' || execution_result from melinda_private.mcp_agent_audit where request_id = '${fullId}' order by id`, false)).split(/\r?\n/);
    // approval_required, pending refusal, substitution refusal, required start row, outcome, replay refusal.
    expect(rows).toEqual(["approval_required/not_run", "denied/not_run", "denied/not_run", "allowed/started", "allowed/ok", "denied/not_run"]);
    const stored = JSON.parse(await psql(`select review_args from melinda_private.agent_approvals where id = '${pending.approval_id}'`, false));
    expect(stored).toEqual(args);
    expect(await psql(`select attempts from melinda_private.agent_approvals where id = '${pending.approval_id}'`, false)).toBe("1");
    const instructions = await psql(`select count(*) from melinda_private.instructions where request_key ='vault-${VAULT_TASKS[0].id}-req-${fullId}'`, false);
    expect(instructions).toBe("1");
  }, 60_000);

  it("does not run again when a retake follows a run whose completion was lost", async () => {
    const requestId = `qa-retake-${randomUUID().replace(/[^a-f]/g, "").slice(0, 16)}`;
    // The same store, except that every completion is lost on the way.
    const lossy = { store: { call: (command: string, args: Record<string, unknown>, rpc?: Parameters<DirectorAuthConfiguration["store"]["call"]>[2]) =>
      command === "approval_complete" ? Promise.reject(new Error("synthetic completion loss")) : config.store.call(command, args, rpc) } } as unknown as DirectorAuthConfiguration;
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config: lossy };
    const args = { task_id: VAULT_TASKS[0].id, status: "berjalan", request_id: requestId };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx)) as { approval_id: string };
    await decideApproval(config, approval_id, "director:qa", "approved");
    const ran = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx)) as { peringatan?: string };
    expect(ran.peringatan).toMatch(/Jangan panggil ulang/);
    // The lease runs out (moved back by the test), and the agent calls again.
    await psql(`update melinda_private.agent_approvals set consumed_at = consumed_at - interval '10 minutes' where id = '${approval_id}'`, false);
    const again = (await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, { ...ctx, config })) as { status: string };
    expect(again.status).toBe("sudah_dijalankan");
    const fullId = `evelyn-${requestId}`;
    expect(await psql(`select count(*) from melinda_private.instructions where request_key ='vault-${VAULT_TASKS[0].id}-req-${fullId}'`, false)).toBe("1");
    expect(await psql(`select status || '/' || attempts from melinda_private.agent_approvals where id = '${approval_id}'`, false)).toBe("completed/2");
    expect(await psql(`select count(*) from melinda_private.mcp_agent_audit where approval_id = '${approval_id}' and execution_result = 'started'`, false)).toBe("1");
  }, 60_000);

  it("does not reopen an unknown outcome whose write the audit shows landed", async () => {
    const requestId = `qa-landed-${randomUUID().replace(/[^a-f]/g, "").slice(0, 16)}`;
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config };
    const args = { task_id: VAULT_TASKS[0].id, status: "berjalan", request_id: requestId };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx)) as { approval_id: string };
    await decideApproval(config, approval_id, "director:qa", "approved");
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx);
    // The write landed but, as far as the approval knows, its outcome was lost.
    await psql(`update melinda_private.agent_approvals set outcome = '{"execution":"unknown"}' where id = '${approval_id}'`, false);
    expect(((await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx)) as { status: string }).status).toBe("hasil_tidak_diketahui");
    // Asking again finds the ok row: nothing reopens and no new decision is needed.
    expect(await executeMcpTool("ubah_status_tugas", args, ctx)).toMatchObject({ status: "sudah_dijalankan", approval_id });
    expect(await psql(`select status || '/' || epoch || '/' || (outcome->>'execution') from melinda_private.agent_approvals where id = '${approval_id}'`, false)).toBe("completed/0/ok");
  }, 60_000);

  it("reopens a start that left no outcome and runs it once in the new epoch", async () => {
    const requestId = `qa-reopen-${randomUUID().replace(/[^a-f]/g, "").slice(0, 16)}`;
    const ctx: McpAuthContext = { agentId: "evelyn", mode: "agent_token", config };
    const args = { task_id: VAULT_TASKS[0].id, status: "berjalan", request_id: requestId };
    const { approval_id } = (await executeMcpTool("ubah_status_tugas", args, ctx)) as { approval_id: string };
    await decideApproval(config, approval_id, "director:qa", "approved");
    // A process takes the run, writes its start row and dies.
    const fullId = `evelyn-${requestId}`;
    const approval = await psql(`select payload_hash || '|' || resource from melinda_private.agent_approvals where id = '${approval_id}'`, false);
    const [payloadHash, resource] = approval.split("|");
    const binding = { id: approval_id, requester: "evelyn", tool: "ubah_status_tugas", resource, requestId: fullId, payloadHash };
    await config.store.call("approval_consume", binding, "melinda_agent_gate");
    await config.store.call("approval_start", { id: approval_id, requestId: fullId, attempt: 1, epoch: 0, authMode: "agent_token", domain: "rsia-melinda" }, "melinda_agent_gate");
    await psql(`update melinda_private.agent_approvals set consumed_at = consumed_at - interval '10 minutes' where id = '${approval_id}'`, false);
    await expect(executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx)).rejects.toThrow(/tidak diketahui/);
    const reopened = (await executeMcpTool("ubah_status_tugas", args, ctx)) as { status: string; approval_id: string };
    expect(reopened).toMatchObject({ status: "approval_required", approval_id });
    await decideApproval(config, approval_id, "director:qa", "approved");
    await executeMcpTool("ubah_status_tugas", { ...args, approval_id }, ctx);
    expect(await psql(`select count(*) from melinda_private.instructions where request_key ='vault-${VAULT_TASKS[0].id}-req-${fullId}'`, false)).toBe("1");
    expect(await psql(`select status || '/' || epoch || '/' || (outcome->>'execution') from melinda_private.agent_approvals where id = '${approval_id}'`, false)).toBe("completed/1/ok");
  }, 60_000);

  it("refuses an agent token a clinical tool and records the denial", async () => {
    const ctx: McpAuthContext = { agentId: "grok-ops", mode: "agent_token", config };
    const before = Number(await psql("select count(*) from melinda_private.mcp_agent_audit where agent_id = 'grok-ops' and tool = 'baca_handover'", false));
    await expect(executeMcpTool("baca_handover", {}, ctx)).rejects.toThrow(/Akses ditolak/);
    const after = Number(await psql("select count(*) from melinda_private.mcp_agent_audit where agent_id = 'grok-ops' and tool = 'baca_handover' and authorization_result = 'denied'", false));
    expect(after).toBe(before + 1);
  }, 30_000);
});
