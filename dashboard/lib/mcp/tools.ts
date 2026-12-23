import { agentMayUse, canonicalTool } from "./agents";
import { mapStoreConflict, outcomeOf, runApproved } from "./approval-runner";
import type { McpAuthContext } from "./auth";
import { CONSEQUENTIAL_TOOLS, recordAudit } from "./gate";
import { McpToolError, runTool, tokenCaller } from "./tool-handlers";

export { MCP_ICONS, MCP_LOGO_URL, MCP_TOOLS, type McpToolDefinition } from "./tool-schemas";
export { McpToolError } from "./tool-handlers";

/**
 * Authorise, then run. Every caller, alias and direct call passes this one check; unknown names and agents are refused.
 * A token caller reaches a consequential tool only through a human approval bound to its exact request.
 */
export async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpAuthContext,
  now = new Date()
): Promise<unknown> {
  const tool = canonicalTool(name);
  if (!tool || !agentMayUse(ctx.agentId, tool)) {
    await recordAudit(ctx, {
      tool: tool ?? (name.replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 80) || "?"),
      authorization: "denied",
      execution: "not_run",
      verification: "not_applicable",
      detail: { reason: tool ? "profile" : "unknown_tool" },
    });
    throw new McpToolError(
      tool
        ? `Akses ditolak: agent '${ctx.agentId}' tidak diizinkan memakai '${name}'.`
        : `Tool '${name}' tidak ditemukan.`
    );
  }
  if (CONSEQUENTIAL_TOOLS.has(tool) && tokenCaller(ctx)) return runApproved(tool, args, ctx, now);
  let output: unknown;
  try {
    output = await runTool(tool, args, ctx, now);
  } catch (error) {
    await recordAudit(ctx, {
      tool,
      authorization: "allowed",
      execution: "failed",
      verification: "not_applicable",
      detail: { error: error instanceof McpToolError ? "rejected" : "error" },
    });
    mapStoreConflict(error, args);
  }
  const result = outcomeOf(tool, output);
  await recordAudit(ctx, {
    tool,
    authorization: "allowed",
    execution: result.execution,
    verification: result.verification,
    detail: result.summary,
  });
  return output;
}
