import { describe, expect, it } from "vitest";
import type { McpAgentId } from "@/lib/mcp/agents";
import type { McpAuthContext, McpAuthMode } from "@/lib/mcp/auth";
import { executeMcpTool } from "@/lib/mcp/tools";
import { VAULT_TASKS } from "@/lib/work-schedule/task-vault";

const ctx = (agentId: McpAgentId, mode: McpAuthMode): McpAuthContext => ({ agentId, mode, config: null });
const close = async (agentId: McpAgentId, mode: McpAuthMode) =>
  ((await executeMcpTool("ubah_status_tugas", { task_id: VAULT_TASKS[0].id, status: "selesai", bypass_rule39: true, request_id: "rule39-test-1" }, ctx(agentId, mode))) as { resolvedStatus: string }).resolvedStatus;

describe("Rule #39 bypass over MCP", () => {
  it("is honoured only in the Director's own session", async () => {
    expect(await close("director", "director_session")).toBe("selesai");
    expect(await close("local-file", "file")).toBe("menunggu_verifikasi_novia");
  });

  it("gives a token no direct write at all; it must go through a Director approval", async () => {
    for (const [agentId, mode] of [["director-legacy", "master_token"], ["evelyn", "agent_token"], ["grok-ops", "agent_token"]] as const) {
      await expect(close(agentId, mode)).rejects.toThrow(/persetujuan Direktur/);
    }
  });
});
