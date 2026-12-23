import { timingSafeEqual } from "node:crypto";
import { DirectorApiError, requireHuman } from "../director/director-api";
import {
  authConfiguration,
  cookieSession,
  hashSecret,
  protectedDirectorMode,
  type DirectorAuthConfiguration,
} from "../director/director-auth";
import { logError, logInfo } from "../log";
import { McpAgentConfigError, parseAgentTokenHashes, type McpAgentId } from "./agents";
import { isOAuthAccessToken, OAUTH_AGENT, OAUTH_CREDENTIAL, oauthSettings, verifyAccessToken } from "./oauth";
import { verifyMcpToken } from "./tokens-store";

/**
 * agent_token: an agent's own token (MELINDAOS_MCP_AGENT_TOKENS), or an
 * OAuth access token from `lib/mcp/oauth.ts` (credential `claude-oauth`, always the claude-oauth profile).
 */
export type McpAuthMode = "file" | "agent_token" | "director_session";

export type McpAuthContext = {
  agentId: McpAgentId;
  mode: McpAuthMode;
  /**
   * Which credential opened the request: the agent id for an agent token, `claude-oauth` for OAuth,
   * "director" or "local". Used for logs, rate limits, and audit rows; never for permissions.
   */
  credential?: string;
  /** Human-readable label for a self-service DB token (`melinda_mcp_tokens`). */
  credentialLabel?: string;
  config: DirectorAuthConfiguration | null;
};

/** The credential name; defaults to the agent id when absent. */
export function credentialOf(ctx: McpAuthContext): string {
  return ctx.credential ?? ctx.agentId;
}

const CONFIG_INVALID = "Konfigurasi kredensial agent MCP tidak valid.";

function equalHex(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Agent token hashes, or a 503 when MELINDAOS_MCP_AGENT_TOKENS is invalid: no partial map is used. */
function agentTokenHashes() {
  try {
    return parseAgentTokenHashes(process.env.MELINDAOS_MCP_AGENT_TOKENS);
  } catch (error) {
    if (!(error instanceof McpAgentConfigError)) throw error;
    logError("mcp_agent_tokens_invalid", error);
    throw new DirectorApiError(503, CONFIG_INVALID);
  }
}

/** First 8 hex of the token's SHA-256: enough to tell a stale token apart, useless for guessing it. */
function rejectAuth(reason: string, message: string, supplied?: string): never {
  logInfo("mcp_auth_rejected", supplied ? { reason, fingerprint: hashSecret(supplied).slice(0, 8) } : { reason });
  throw new DirectorApiError(401, message);
}

function safeAuthConfig(): DirectorAuthConfiguration | null {
  try {
    return authConfiguration();
  } catch {
    return null;
  }
}

export async function authenticateMcp(request: Request): Promise<McpAuthContext> {
  const authorization = request.headers.get("Authorization");

  if (authorization !== null) {
    // `Bearer ${TOKEN}` with an unset TOKEN arrives as a bare "Bearer" (header values are trimmed): an empty token.
    if (/^bearer$/i.test(authorization.trim())) rejectAuth("empty", "Token MCP kosong.");
    if (!authorization.startsWith("Bearer ") || authorization.length > 512) {
      rejectAuth("format", "Header Authorization Bearer tidak valid.");
    }
    const supplied = authorization.slice(7).trim();
    if (!supplied) rejectAuth("empty", "Token MCP kosong.");
    // An OAuth access token (claude.ai custom connector) is checked on its own, before the static token map, so a
    // broken static map never locks out the connector. It always runs as the read-only claude-oauth profile, as a token
    // caller: no clinical document, no write without an approval.
    if (isOAuthAccessToken(supplied)) {
      const settings = oauthSettings();
      if (!settings || !verifyAccessToken(settings, supplied)) rejectAuth("oauth", "Token OAuth MCP tidak valid atau kedaluwarsa.", supplied);
      logInfo("mcp_auth_ok", { credential: OAUTH_CREDENTIAL });
      return { agentId: OAUTH_AGENT, mode: "agent_token", credential: OAUTH_CREDENTIAL, config: settings.config };
    }
    const agentHashes = agentTokenHashes();
    const suppliedHash = hashSecret(supplied);
    // Compare against every configured hash so the timing does not tell which one matched.
    let agent: McpAgentId | null = null;
    for (const [hash, agentId] of agentHashes) {
      if (equalHex(suppliedHash, hash)) agent = agentId;
    }
    if (agent) {
      logInfo("mcp_auth_ok", { credential: agent });
      return { agentId: agent, mode: "agent_token", credential: agent, config: safeAuthConfig() };
    }
    const config = safeAuthConfig();
    if (config && supplied.startsWith("mos_ag_")) {
      const dbToken = await verifyMcpToken(config, suppliedHash);
      if (dbToken) {
        const agentId: McpAgentId = dbToken.preset === "read_only" ? "agent-read" : "agent";
        const credential = `tok-${dbToken.id.slice(0, 8).toLowerCase()}`;
        logInfo("mcp_auth_ok", { credential, preset: dbToken.preset });
        return { agentId, mode: "agent_token", credential, credentialLabel: dbToken.label, config };
      }
    }
    const configured = agentHashes.size > 0 || config !== null;
    if (!protectedDirectorMode() && !configured) {
      return { agentId: "local-file", mode: "file", credential: "local", config };
    }
    if (!configured) throw new DirectorApiError(401, "Token MCP belum dikonfigurasi di server.");
    rejectAuth("mismatch", "Token MCP tidak valid.", supplied);
  }

  if (!protectedDirectorMode()) {
    return { agentId: "local-file", mode: "file", credential: "local", config: safeAuthConfig() };
  }

  if (cookieSession(request)) {
    // requireHuman resolves only the Director's own passcode session, never a staff or doctor account. This session
    // writes without an approval, so a POST must also carry the same-origin CSRF token.
    const human = await requireHuman(request, undefined, request.method !== "GET");
    return { agentId: "director", mode: "director_session", credential: "director", config: human.config };
  }

  rejectAuth("missing", "Token MCP tidak valid atau belum disertakan.");
}
