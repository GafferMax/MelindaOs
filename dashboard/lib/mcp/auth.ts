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
import { McpAgentConfigError, parseAgentTokenHashes, type ExternalAgentId, type McpAgentId } from "./agents";
import { isOAuthAccessToken, OAUTH_CLIENTS, oauthSettings, verifyAccessToken } from "./oauth";

/**
 * agent_token: an agent's own token (MELINDAOS_MCP_AGENT_TOKENS, or its own setting in OWN_HASH_SETTINGS), or an
 * OAuth access token from `lib/mcp/oauth.ts` (Claude as `claude-duet`, ChatGPT as `atlas`, Gemini as `jesse`).
 * master_token: a legacy credential, either the old shared token or a per-bot token from MELINDAOS_MCP_TOKEN_HASHES,
 * all of which run as `director-legacy`.
 */
export type McpAuthMode = "file" | "master_token" | "agent_token" | "director_session";

export type McpAuthContext = {
  agentId: McpAgentId;
  mode: McpAuthMode;
  /**
   * Which credential opened the request: a bot name from MELINDAOS_MCP_TOKEN_HASHES, "shared" for the old shared token,
   * the agent id for an agent token, "director" or "local". Used for logs, rate limits, audit rows and to keep one bot's
   * request ids apart from another's; never for permissions. Absent means "shared" for a legacy token, else the agent id.
   */
  credential?: string;
  config: DirectorAuthConfiguration | null;
};

/** The credential name; absent, a legacy token is the old shared one and anything else is named by its agent. */
export function credentialOf(ctx: McpAuthContext): string {
  return ctx.credential ?? (ctx.mode === "master_token" ? "shared" : ctx.agentId);
}

/** True for a legacy per-bot token, the only credential whose name the operator chooses. */
export function isBotCredential(ctx: McpAuthContext): boolean {
  return ctx.mode === "master_token" && credentialOf(ctx) !== "shared";
}

/** Credential names the server assigns itself. */
const RESERVED_CREDENTIALS = new Set<string>(["shared", "director", "local", ...Object.values(OAUTH_CLIENTS).map((client) => client.credential)]);
const CREDENTIAL_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const CONFIG_INVALID = "Konfigurasi kredensial agent MCP tidak valid.";

type BotHash = { name: string; hash: string };

function equalHex(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function configuredTokenHash(): string | null {
  const rawHash = process.env.MELINDAOS_MCP_TOKEN_HASH?.trim().toLowerCase() ?? "";
  if (SHA256_HEX.test(rawHash)) return rawHash;
  const rawToken = process.env.MELINDAOS_MCP_TOKEN?.trim() ?? "";
  if (rawToken.length > 0) return hashSecret(rawToken);
  return null;
}

/**
 * Per-bot legacy tokens: MELINDAOS_MCP_TOKEN_HASHES holds `name=sha256hex` entries, comma-separated. Any malformed entry
 * makes the whole setting invalid (503), so a typo never silently locks one bot out.
 */
function botTokenHashes(): BotHash[] {
  const entries: BotHash[] = [];
  const names = new Set<string>();
  const hashes = new Set<string>();
  for (const part of (process.env.MELINDAOS_MCP_TOKEN_HASHES ?? "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const separator = item.indexOf("=");
    const name = separator < 0 ? "" : item.slice(0, separator).trim();
    const hash = separator < 0 ? "" : item.slice(separator + 1).trim().toLowerCase();
    if (!CREDENTIAL_NAME.test(name) || RESERVED_CREDENTIALS.has(name) || !SHA256_HEX.test(hash) || names.has(name) || hashes.has(hash)) {
      logInfo("mcp_auth_config_invalid", { entry: entries.length + 1 });
      throw new DirectorApiError(503, CONFIG_INVALID);
    }
    names.add(name);
    hashes.add(hash);
    entries.push({ name, hash });
  }
  return entries;
}

/**
 * Agents whose hash has its own setting: MELINDAOS_MCP_AGENT_TOKENS is write-only in Vercel, so adding one agent there
 * means re-entering every other agent's hash. A bad or reused value here is skipped and logged, which locks out that
 * agent alone.
 */
const OWN_HASH_SETTINGS = [
  ["grokbot", "MELINDAOS_MCP_GROKBOT_TOKEN_HASH"],
  ["melinda", "MELINDAOS_MCP_MELINDA_TOKEN_HASH"],
] as const satisfies readonly (readonly [ExternalAgentId, string])[];

function addOwnHashes(hashes: Map<string, ExternalAgentId>, taken: readonly (string | null)[]): void {
  for (const [agentId, setting] of OWN_HASH_SETTINGS) {
    const hash = process.env[setting]?.trim().toLowerCase() ?? "";
    if (!hash) continue;
    if (!SHA256_HEX.test(hash) || hashes.has(hash) || taken.includes(hash)) {
      logInfo(`mcp_${agentId}_hash_ignored`, { reason: SHA256_HEX.test(hash) ? "reused" : "format" });
      continue;
    }
    hashes.set(hash, agentId);
  }
}

/** Agent token hashes, or a 503 when any map is broken or two credentials share a token: no partial map is used. */
function agentTokenHashes(legacyHash: string | null, bots: BotHash[]) {
  try {
    const hashes = parseAgentTokenHashes(process.env.MELINDAOS_MCP_AGENT_TOKENS);
    if (legacyHash && hashes.has(legacyHash)) throw new McpAgentConfigError("Token agent sama dengan token bersama lama.");
    if (bots.some((bot) => hashes.has(bot.hash) || bot.hash === legacyHash)) throw new McpAgentConfigError("Token bot sama dengan token lain.");
    addOwnHashes(hashes, [legacyHash, ...bots.map((bot) => bot.hash)]);
    return hashes;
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
    // An OAuth access token (Claude, ChatGPT or Gemini connector) is checked on its own, before the static token maps, so a
    // broken static map never locks out the connector. It runs as the profile of the app the
    // Director approved, as a token caller: no clinical document, no write without an approval.
    if (isOAuthAccessToken(supplied)) {
      const settings = oauthSettings();
      const client = settings && verifyAccessToken(settings, supplied);
      if (!settings || !client) rejectAuth("oauth", "Token OAuth MCP tidak valid atau kedaluwarsa.", supplied);
      logInfo("mcp_auth_ok", { credential: client.credential });
      return { agentId: client.agent, mode: "agent_token", credential: client.credential, config: settings.config };
    }
    const legacyHash = configuredTokenHash();
    const bots = botTokenHashes();
    const agentHashes = agentTokenHashes(legacyHash, bots);
    const suppliedHash = hashSecret(supplied);
    // Compare against every configured hash so the timing does not tell which one matched.
    let agent: McpAgentId | null = null;
    for (const [hash, agentId] of agentHashes) {
      if (equalHex(suppliedHash, hash)) agent = agentId;
    }
    let bot: string | null = null;
    for (const entry of bots) {
      if (equalHex(suppliedHash, entry.hash)) bot = entry.name;
    }
    const shared = legacyHash !== null && equalHex(suppliedHash, legacyHash);
    if (agent) {
      logInfo("mcp_auth_ok", { credential: agent });
      return { agentId: agent, mode: "agent_token", credential: agent, config: safeAuthConfig() };
    }
    // A per-bot legacy token keeps working, but with the legacy profile: no clinical tools, writes only after an approval.
    if (bot || shared) {
      const credential = bot ?? "shared";
      logInfo("mcp_auth_ok", { credential });
      return { agentId: "director-legacy", mode: "master_token", credential, config: safeAuthConfig() };
    }
    const configured = legacyHash !== null || bots.length > 0 || agentHashes.size > 0;
    if (!protectedDirectorMode() && !configured) {
      return { agentId: "local-file", mode: "file", credential: "local", config: safeAuthConfig() };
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
