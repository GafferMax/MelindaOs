import { randomBytes } from "node:crypto";
import { hashSecret, type DirectorAuthConfiguration } from "../director/director-auth";
import { DirectorStoreError } from "../director/director-store";

const RPC = "melinda_mcp_tokens";

export const MCP_TOKEN_PRESETS = ["read_only", "read_write_approval"] as const;
export type McpTokenPreset = (typeof MCP_TOKEN_PRESETS)[number];

export const MCP_TOKEN_PRESET_LABELS: Readonly<Record<McpTokenPreset, string>> = {
  read_only: "Baca saja (8 tool non-klinis)",
  read_write_approval: "Baca dan tulis lewat persetujuan Direktur (18 tool non-klinis)",
};

export type McpTokenRecord = {
  id: string;
  label: string;
  preset: McpTokenPreset;
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
};

export type VerifiedMcpToken = {
  id: string;
  label: string;
  preset: McpTokenPreset;
  fingerprint: string;
};

/** Generate a bearer token with the `mos_ag_` prefix (no dot, cannot collide with `mos-at.` OAuth tokens). */
export function generateRawAgentToken(): string {
  return `mos_ag_${randomBytes(32).toString("base64url")}`;
}

export async function createMcpToken(
  config: DirectorAuthConfiguration,
  input: { label: string; preset: McpTokenPreset; createdBy: string },
): Promise<{ token: McpTokenRecord; rawToken: string }> {
  const rawToken = generateRawAgentToken();
  const tokenHash = hashSecret(rawToken);
  const fingerprint = tokenHash.slice(0, 8);
  const result = await config.store.call<{ token: McpTokenRecord }>(
    "create",
    {
      label: input.label,
      preset: input.preset,
      tokenHash,
      fingerprint,
      actor: input.createdBy,
    },
    RPC,
  );
  return { token: result.token, rawToken };
}

export async function listMcpTokens(config: DirectorAuthConfiguration): Promise<McpTokenRecord[]> {
  const result = await config.store.call<{ tokens: McpTokenRecord[] }>("list", {}, RPC);
  return result.tokens;
}

export async function revokeMcpToken(
  config: DirectorAuthConfiguration,
  id: string,
  actor: string,
): Promise<McpTokenRecord> {
  const result = await config.store.call<{ token: McpTokenRecord }>("revoke", { id, actor }, RPC);
  return result.token;
}

/**
 * Look up an active DB-issued agent token by its SHA-256 hex hash.
 * Graceful rollout: if migration 202612230001 has not been applied yet (`missing_function`),
 * return `null` so static env tokens and OAuth continue working.
 */
export async function verifyMcpToken(
  config: DirectorAuthConfiguration,
  tokenHash: string,
): Promise<VerifiedMcpToken | null> {
  try {
    const result = await config.store.call<{ found: boolean; token: VerifiedMcpToken | null }>(
      "verify",
      { tokenHash },
      RPC,
    );
    return result.found && result.token ? result.token : null;
  } catch (error) {
    if (error instanceof DirectorStoreError && error.code === "missing_function") {
      return null;
    }
    throw error;
  }
}
