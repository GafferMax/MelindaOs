import type { DirectorAuthConfiguration } from "../director/director-auth";
import { canonicalHash } from "../director/director-store";
import { logError } from "../log";
import type { McpToolName } from "./agents";
import { credentialOf, type McpAuthContext } from "./auth";

/** Approvals and audit for agent MCP calls, backed by `melinda_agent_gate` (migration 202611280001). */
const RPC = "melinda_agent_gate";
/** This server serves one operating domain; an audit row can only name it. */
export const MCP_DOMAIN = "rsia-melinda";

/** Tools that change institutional state. A token caller runs them only with a human approval, unless its profile has `fullAccess`. */
export const CONSEQUENTIAL_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  "simpan_jadwal",
  "ubah_status_tugas",
  "buat_arahan",
  "terbitkan_morning_brief",
  "terbitkan_warta",
  "sinkronkan_halaman",
  "usulkan_edit_dokumen",
]);

export type ApprovalStatus = "pending" | "approved" | "rejected" | "consumed" | "completed" | "failed" | "expired";

export type AgentApproval = {
  id: string;
  requester: string;
  tool: string;
  resource: string;
  requestId: string;
  payloadHash: string;
  summary: string;
  /** The normalized arguments the Director reviews and the run uses. */
  args: Record<string, unknown>;
  attempts: number;
  /** Raised each time an 'unknown' approval is reopened; audit rows carry it. */
  epoch: number;
  status: ApprovalStatus;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  consumedAt: string | null;
  completedAt: string | null;
  outcome: Record<string, unknown> | null;
  createdAt: string;
};

export type ApprovalBinding = { requester: string; tool: McpToolName; resource: string; requestId: string; payloadHash: string };

/** The normalized payload an approval covers: the tool and its arguments, without the approval reference itself. */
export function approvalPayloadHash(tool: McpToolName, args: Record<string, unknown>): string {
  const rest: Record<string, unknown> = { ...args };
  delete rest.approval_id;
  return canonicalHash({ tool, args: rest });
}

/** An approval is valid for four hours: long enough for the Director to answer, short enough that the day has not moved on. */
export const APPROVAL_TTL_SECONDS = 4 * 60 * 60;

export async function requestApproval(config: DirectorAuthConfiguration, binding: ApprovalBinding, summary: string, args: Record<string, unknown>) {
  return config.store.call<{ approval: AgentApproval; replayed: boolean }>("approval_request", { ...binding, summary, args, ttlSeconds: APPROVAL_TTL_SECONDS }, RPC);
}

export async function consumeApproval(config: DirectorAuthConfiguration, id: string, binding: ApprovalBinding) {
  return config.store.call<{ consumed: boolean; approval: AgentApproval }>("approval_consume", { id, ...binding }, RPC);
}

/** The run that holds this epoch and attempt; a stalled run from an earlier one cannot start or complete. */
export type RunFence = { attempt: number; epoch: number };

export async function completeApproval(config: DirectorAuthConfiguration, id: string, requestId: string, fence: RunFence, result: "completed" | "failed", outcome: Record<string, unknown>) {
  return config.store.call<{ approval: AgentApproval }>("approval_complete", { id, requestId, ...fence, result, outcome }, RPC);
}

/**
 * Fences one run, atomically under the approval's lock: "start" wrote the start row and the run may go; "done" means an
 * earlier start, in any epoch, finished (now closed as completed with that run's execution); "unknown" means a start of this
 * epoch is not settled by a refusal (closed, nothing runs); "stale" means this run no longer holds the attempt or its lease.
 */
export async function startApproval(config: DirectorAuthConfiguration, ctx: McpAuthContext, id: string, requestId: string, fence: RunFence) {
  return config.store.call<{ state: "start" | "done" | "unknown" | "stale"; approval: AgentApproval }>(
    "approval_start",
    { id, requestId, ...fence, authMode: ctx.mode, domain: MCP_DOMAIN },
    RPC
  );
}

export async function decideApproval(config: DirectorAuthConfiguration, id: string, approver: string, decision: "approved" | "rejected") {
  return config.store.call<{ approval: AgentApproval }>("approval_decide", { id, approver, decision }, RPC);
}

export async function listApprovals(config: DirectorAuthConfiguration, status?: ApprovalStatus) {
  return (await config.store.call<{ approvals: AgentApproval[] }>("approval_list", { ...(status ? { status } : {}), limit: 50 }, RPC)).approvals;
}

export type AuditEntry = {
  tool: string;
  requestId?: string | null;
  authorization: "allowed" | "denied" | "approval_required";
  approvalId?: string | null;
  execution: "ok" | "failed" | "partial" | "not_run" | "started";
  verification: "verified" | "unverified" | "not_applicable";
  resource?: string | null;
  detail?: Record<string, string | number | boolean>;
};

/**
 * One audit row per MCP tool call. It names the agent, tool and outcome and never the arguments, so no payload or
 * patient data reaches it. Writing it must not break a read; a lost row is logged.
 */
export async function recordAudit(ctx: McpAuthContext, entry: AuditEntry): Promise<boolean> {
  if (!ctx.config) return false;
  try {
    await ctx.config.store.call(
      "audit_write",
      {
        agentId: ctx.agentId,
        authMode: ctx.mode,
        domain: MCP_DOMAIN,
        requestId: entry.requestId ?? null,
        tool: entry.tool.slice(0, 80),
        authorization: entry.authorization,
        approvalId: entry.approvalId ?? null,
        execution: entry.execution,
        verification: entry.verification,
        resource: entry.resource?.slice(0, 160) ?? null,
        detail: { ...entry.detail, credential: credentialOf(ctx) },
      },
      RPC
    );
    return true;
  } catch (error) {
    logError("mcp_audit_write", error);
    return false;
  }
}
