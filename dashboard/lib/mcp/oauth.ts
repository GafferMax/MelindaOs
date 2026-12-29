import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { clientAddress, DirectorApiError, jsonResponse, rateLimit, requireHuman } from "../director/director-api";
import { authConfiguration, hashSecret, type DirectorAuthConfiguration } from "../director/director-auth";
import { logInfo } from "../log";
import type { McpAgentId } from "./agents";

/**
 * OAuth 2.1 for the dashboard MCP, so claude.ai and ChatGPT can add `/api/mcp` as a custom connector.
 *
 * - Discovery: protected resource metadata (RFC 9728) and authorization server metadata (RFC 8414).
 * - Clients register themselves (RFC 7591) as public clients; only Claude's and ChatGPT's own callback URLs are accepted.
 * - Gemini Enterprise cannot register itself, so it is one fixed confidential client (GEMINI_CLIENT_ID) whose secret hash is
 *   in MELINDAOS_MCP_JESSE_CLIENT_SECRET_HASH. Without that setting the client does not exist.
 * - The Director approves on a consent page while signed in with the Director passcode session.
 * - Authorization code. A public client needs PKCE S256, and its refresh tokens rotate and work once. Gemini proves itself
 *   with its secret on every token call, so there PKCE is optional (its form may not offer it) and a refresh token is reusable.
 * - The callback URL decides the profile: Claude runs as `claude-duet`, ChatGPT as `atlas` and Gemini as `jesse`. The client
 *   name never does, because the caller picks it. Claude and ChatGPT are read-only; `jesse` may also ask for writes, which
 *   run only after the Director approves each one. No clinical tool is reachable.
 *
 * Nothing new is stored: clients, codes and tokens are HMAC-signed with MELINDAOS_MCP_OAUTH_SECRET, and the one-use
 * rule for codes and refresh tokens rides on the existing `rate_limit` store command (a bucket with limit 1).
 * Rotating that secret, or changing the Director passcode, ends every grant at once. Without the secret, OAuth is off
 * and `/api/mcp` behaves exactly as before.
 */

export type OAuthClientKind = "claude" | "chatgpt" | "gemini";
type OAuthClientProfile = {
  agent: McpAgentId;
  /** The name on logs, rate limits and audit rows. Reserved, so no legacy token can claim it. */
  credential: string;
  app: string;
  /** The only scope its tokens carry. */
  scope: string;
  /** What the consent page says the app may read. */
  reads: readonly string[];
  /** What the consent page says about changing data. */
  writes: string;
};
const NO_WRITES = "Akses ini tidak bisa mengubah data apa pun dan tidak membuka handover, roster atau insiden klinis.";
export const OAUTH_SCOPE = "mcp:read";
export const OAUTH_CLIENTS: Readonly<Record<OAuthClientKind, OAuthClientProfile>> = {
  claude: {
    agent: "claude-duet",
    credential: "claude-oauth",
    app: "Claude",
    scope: OAUTH_SCOPE,
    reads: ["dokumen pengetahuan yang boleh dibaca agent", "Task Vault, Morning Brief dan Warta", "ringkasan agregat Medify"],
    writes: NO_WRITES,
  },
  chatgpt: {
    agent: "atlas",
    credential: "chatgpt-oauth",
    app: "ChatGPT (Atlas)",
    scope: OAUTH_SCOPE,
    reads: ["dokumen pengetahuan yang boleh dibaca agent", "jadwal, tugas, Task Vault, Morning Brief dan Warta", "seluruh ringkasan agregat Medify, termasuk keuangan"],
    writes: NO_WRITES,
  },
  gemini: {
    agent: "jesse",
    credential: "gemini-oauth",
    app: "Gemini (Jesse)",
    scope: "mcp:agent",
    reads: ["dokumen pengetahuan yang boleh dibaca agent", "jadwal, tugas, Task Vault, Morning Brief dan Warta", "seluruh ringkasan agregat Medify, termasuk keuangan"],
    writes: "Akses ini bisa mengusulkan perubahan jadwal, tugas, arahan, brief, warta dan dokumen. Setiap perubahan baru berjalan setelah Anda menyetujuinya di halaman Director Review. Handover, roster dan insiden klinis tidak terbuka.",
  },
};
export const MCP_PATH = "/api/mcp";
export const PROTECTED_RESOURCE_PATH = "/api/oauth/protected-resource";
export const AUTHORIZE_PATH = "/api/oauth/authorize";
export const TOKEN_PATH = "/api/oauth/token";
export const REGISTER_PATH = "/api/oauth/register";

const MIN_SECRET_LENGTH = 32;
const ACCESS_TTL = 3600;
/** One day: the `rate_limit` store drops a bucket a day after it opens, so a refresh token must not outlive that. */
const REFRESH_TTL = 86_400;
/** Gemini's refresh token is not one-use, so the day limit above does not bind it. Each refresh hands out a fresh 30 days. */
const CONFIDENTIAL_REFRESH_TTL = 30 * 86_400;
const CODE_TTL = 300;
const REQUEST_TTL = 600;
const MAX_FORM_BYTES = 16_384;
const MAX_TOKEN_LENGTH = 8192;
const MAX_STATE_LENGTH = 4096;

/** claude.ai, Claude Desktop, mobile and Cowork use this callback; Claude Code uses a loopback one on any port. */
const HOSTED_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
/** ChatGPT's stable callback, and the per-connector one it uses for some servers. */
const CHATGPT_CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";
const CHATGPT_CONNECTOR_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;
/** Gemini Enterprise's one callback, for every edition. */
const GEMINI_CALLBACK = "https://vertexaisearch.cloud.google.com/oauth-redirect";
/** Typed by hand into the Gemini admin form; public, unlike its secret. */
export const GEMINI_CLIENT_ID = "melindaos-jesse";
const GEMINI_SECRET_SETTING = "MELINDAOS_MCP_JESSE_CLIENT_SECRET_HASH";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

const PREFIX = { client: "mos-client", request: "mos-req", code: "mos-code", access: "mos-at", refresh: "mos-rt" } as const;
type Kind = keyof typeof PREFIX;

export type OAuthSettings = {
  config: DirectorAuthConfiguration;
  secret: string;
  issuer: string;
  resource: string;
};

/** `k` is random, so two registrations with the same metadata in the same second still get different client ids. */
type ClientPayload = { r: string[]; n: string; iat: number; k: string };
/** `cc` is the PKCE challenge, or empty when a confidential client sent none. */
type RequestPayload = { c: string; r: string; cc: string; s: string | null; exp: number };
type CodePayload = { c: string; r: string; cc: string; sub: string; cv: string; jti: string; exp: number };
/** `k` is the app the grant belongs to; absent on tokens issued before ChatGPT was supported, which are all Claude's. */
type TokenPayload = { k?: OAuthClientKind; c: string; sub: string; cv: string; aud: string; scope: string; jti: string; exp: number };

/** The OAuth configuration, or null when OAuth is off (no secret, a short one, or no protected Director store). */
export function oauthSettings(): OAuthSettings | null {
  const secret = process.env.MELINDAOS_MCP_OAUTH_SECRET?.trim() ?? "";
  if (secret.length < MIN_SECRET_LENGTH) return null;
  let config: DirectorAuthConfiguration | null;
  try {
    config = authConfiguration();
  } catch {
    return null;
  }
  if (!config) return null;
  return { config, secret, issuer: config.origin, resource: `${config.origin}${MCP_PATH}` };
}

const now = () => Math.floor(Date.now() / 1000);
const shortHash = (value: string) => hashSecret(value).slice(0, 32);

/** The SHA-256 of Gemini's client secret, or null when Gemini access is off (unset or malformed). */
function geminiSecretHash(): string | null {
  const hash = process.env[GEMINI_SECRET_SETTING]?.trim().toLowerCase() ?? "";
  if (!hash) return null;
  if (/^[a-f0-9]{64}$/.test(hash)) return hash;
  logInfo("mcp_jesse_hash_ignored", { reason: "format" });
  return null;
}

/**
 * Ties every grant to the current Director passcode: a new passcode ends them all. Gemini's are also tied to its client
 * secret, so changing or removing that setting ends Gemini's access at once and nobody else's.
 */
function credentialVersion(config: DirectorAuthConfiguration, kind: OAuthClientKind): string {
  const own = kind === "gemini" ? `:${geminiSecretHash() ?? "off"}` : "";
  return hashSecret(`mcp-oauth:${config.passcodeHash}${own}`).slice(0, 32);
}

function mac(secret: string, text: string): Buffer {
  return createHmac("sha256", secret).update(text).digest();
}

function sign(secret: string, kind: Kind, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${PREFIX[kind]}.${body}.${mac(secret, `${PREFIX[kind]}.${body}`).toString("base64url")}`;
}

function verify<T extends object>(secret: string, kind: Kind, token: unknown): T | null {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX[kind]) return null;
  const expected = mac(secret, `${parts[0]}.${parts[1]}`);
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const exp = (value as { exp?: unknown }).exp;
    if (exp !== undefined && (typeof exp !== "number" || exp <= now())) return null;
    return value as T;
  } catch {
    return null;
  }
}

/** True for a string shaped like an OAuth access token from this server; static agent tokens never contain a dot. */
export function isOAuthAccessToken(value: string): boolean {
  return value.startsWith(`${PREFIX.access}.`);
}

/** The app a token was issued to, or null for a value this server does not know. */
function tokenKind(payload: TokenPayload): OAuthClientKind | null {
  const kind = payload.k ?? "claude";
  return Object.hasOwn(OAUTH_CLIENTS, kind) ? kind : null;
}

/** The app profile behind a valid access token for this resource, or null. */
export function verifyAccessToken(settings: OAuthSettings, token: string): OAuthClientProfile | null {
  const payload = verify<TokenPayload>(settings.secret, "access", token);
  if (!payload) return null;
  const kind = tokenKind(payload);
  if (!kind || (kind === "gemini" && !geminiSecretHash())) return null;
  if (payload.aud !== settings.resource || payload.scope !== OAUTH_CLIENTS[kind].scope) return null;
  if (payload.sub !== settings.config.reviewerId || payload.cv !== credentialVersion(settings.config, kind)) return null;
  return OAUTH_CLIENTS[kind];
}

/** The client behind an id: Gemini's fixed one while its secret is configured, else a self-registered one. */
function findClient(settings: OAuthSettings, clientId: string): ClientPayload | null {
  if (clientId === GEMINI_CLIENT_ID) return geminiSecretHash() ? { r: [GEMINI_CALLBACK], n: "Gemini Enterprise", iat: 0, k: "" } : null;
  return verify<ClientPayload>(settings.secret, "client", clientId);
}

/** A redirect URI a self-registered client may use: Claude's or ChatGPT's hosted callback, or a loopback `/callback` for Claude Code. */
export function allowedRedirectUri(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 300) return null;
  if (value === HOSTED_CALLBACK || value === CHATGPT_CALLBACK || CHATGPT_CONNECTOR_CALLBACK.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback =
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.pathname === "/callback" &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password;
  return loopback ? value : null;
}

/** Which app an allowed redirect URI belongs to. */
function redirectKind(redirectUri: string): OAuthClientKind {
  if (redirectUri === GEMINI_CALLBACK) return "gemini";
  return new URL(redirectUri).host === "chatgpt.com" ? "chatgpt" : "claude";
}

/** RFC 8252 7.3: a loopback redirect matches a registered one whatever its port. */
function redirectRegistered(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  const ask = new URL(requested);
  if (ask.protocol !== "http:") return false;
  return registered.some((entry) => {
    const known = new URL(entry);
    return known.protocol === "http:" && known.hostname === ask.hostname && known.pathname === ask.pathname;
  });
}

function pkceMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== "string" || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/** Marks a one-use id as spent. False when it was spent before. */
async function spendOnce(settings: OAuthSettings, bucket: string, seconds: number): Promise<boolean> {
  try {
    await rateLimit(settings.config, bucket, 1, seconds);
    return true;
  } catch (error) {
    if (error instanceof DirectorApiError && error.status === 429) return false;
    throw error;
  }
}

export class OAuthError extends Error {
  override readonly name = "OAuthError";
  constructor(public readonly status: number, public readonly code: string, description: string) {
    super(description);
  }
}

function oauthJson(body: unknown, status = 200): Response {
  return jsonResponse(body, status, { Pragma: "no-cache" });
}

function oauthErrorResponse(error: OAuthError): Response {
  return oauthJson({ error: error.code, error_description: error.message }, error.status);
}

function requireSettings(): OAuthSettings {
  const settings = oauthSettings();
  if (!settings) throw new OAuthError(404, "invalid_request", "OAuth MCP belum diaktifkan.");
  return settings;
}

async function readText(request: Request, limit: number): Promise<string> {
  const length = request.headers.get("Content-Length");
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) throw new OAuthError(413, "invalid_request", "Ukuran permintaan melebihi batas.");
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new OAuthError(413, "invalid_request", "Ukuran permintaan melebihi batas.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readForm(request: Request): Promise<URLSearchParams> {
  const type = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    throw new OAuthError(400, "invalid_request", "Gunakan Content-Type application/x-www-form-urlencoded.");
  }
  return new URLSearchParams(await readText(request, MAX_FORM_BYTES));
}

/* ------------------------------------------------------------------ discovery */

export function protectedResourceMetadata(): Response {
  const settings = oauthSettings();
  if (!settings) return oauthJson({ error: "not_found" }, 404);
  return oauthJson({
    resource: settings.resource,
    authorization_servers: [settings.issuer],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "MelindaOS MCP",
  });
}

export function authorizationServerMetadata(): Response {
  const settings = oauthSettings();
  if (!settings) return oauthJson({ error: "not_found" }, 404);
  const base = settings.issuer;
  return oauthJson({
    issuer: base,
    authorization_endpoint: `${base}${AUTHORIZE_PATH}`,
    token_endpoint: `${base}${TOKEN_PATH}`,
    registration_endpoint: `${base}${REGISTER_PATH}`,
    scopes_supported: [OAUTH_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  });
}

/** The `WWW-Authenticate` value for a 401 from `/api/mcp`; it points the client at the metadata when OAuth is on. */
export function mcpChallenge(tokenSupplied: boolean): string {
  const settings = oauthSettings();
  const parts = ['Bearer realm="MelindaOS MCP"'];
  if (settings) {
    parts.push(`resource_metadata="${settings.issuer}${PROTECTED_RESOURCE_PATH}"`, `scope="${OAUTH_SCOPE}"`);
  }
  if (tokenSupplied) parts.push('error="invalid_token"');
  return parts.join(", ");
}

/* ------------------------------------------------------------------ registration */

export async function registerClient(request: Request): Promise<Response> {
  try {
    const settings = requireSettings();
    await rateLimit(settings.config, `oauth-register:${clientAddress(request)}`, 30, 3600);
    const type = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    if (type !== "application/json") throw new OAuthError(400, "invalid_client_metadata", "Gunakan Content-Type application/json.");
    let body: unknown;
    try {
      body = JSON.parse(await readText(request, MAX_FORM_BYTES));
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      throw new OAuthError(400, "invalid_client_metadata", "Body JSON tidak valid.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new OAuthError(400, "invalid_client_metadata", "Body JSON tidak valid.");
    const metadata = body as Record<string, unknown>;
    const uris = metadata.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5) {
      throw new OAuthError(400, "invalid_redirect_uri", "redirect_uris wajib berisi 1 sampai 5 alamat.");
    }
    const redirects = uris.map(allowedRedirectUri);
    if (redirects.some((uri) => uri === null)) {
      throw new OAuthError(400, "invalid_redirect_uri", "Hanya alamat callback Claude atau ChatGPT yang diterima.");
    }
    if (new Set((redirects as string[]).map(redirectKind)).size > 1) {
      throw new OAuthError(400, "invalid_redirect_uri", "Satu klien hanya boleh memakai callback satu aplikasi.");
    }
    const name = typeof metadata.client_name === "string" && metadata.client_name.trim() ? metadata.client_name.trim().slice(0, 80) : "Klien MCP";
    const issuedAt = now();
    const clientId = sign(settings.secret, "client", { r: redirects as string[], n: name, iat: issuedAt, k: randomBytes(8).toString("hex") } satisfies ClientPayload);
    logInfo("mcp_oauth_client_registered", { client: shortHash(clientId).slice(0, 8) });
    return oauthJson(
      {
        client_id: clientId,
        client_id_issued_at: issuedAt,
        client_name: name,
        redirect_uris: redirects,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: OAUTH_SCOPE,
      },
      201,
    );
  } catch (error) {
    if (error instanceof OAuthError) return oauthErrorResponse(error);
    throw error;
  }
}

/* ------------------------------------------------------------------ consent page */

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const STYLE =
  "body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f6f7f9;color:#1d2433;margin:0;padding:24px}" +
  "main{max-width:520px;margin:40px auto;background:#fff;border:1px solid #dde1e7;border-radius:12px;padding:28px}" +
  "h1{font-size:1.3rem;margin:0 0 12px}p,li{line-height:1.5}.note{color:#5b6475;font-size:.92rem}" +
  ".error{background:#fdecec;border:1px solid #f3b9b9;color:#8a1f1f;padding:10px 12px;border-radius:8px}" +
  "form{display:flex;gap:12px;margin-top:20px}button{font-size:1rem;padding:10px 18px;border-radius:8px;border:1px solid #1d4ed8;cursor:pointer}" +
  ".allow{background:#1d4ed8;color:#fff}.deny{background:#fff;color:#1d4ed8}";

const HTML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * `same-origin` on the consent page, because a browser sends `Origin: null` on a form post from a `no-referrer` page and
 * the post must carry the real origin. Every other page (errors, the hand-back with the code) stays `no-referrer`.
 */
type PageReferrer = "no-referrer" | "same-origin";

function htmlPage(title: string, body: string, status = 200, head = "", referrer: PageReferrer = "no-referrer"): Response {
  const html =
    `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="referrer" content="${referrer}"><meta name="robots" content="noindex, nofollow">${head}` +
    `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": PAGE_CSP,
      "Referrer-Policy": referrer,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

function errorPage(message: string, status: number): Response {
  return htmlPage("Permintaan akses ditolak", `<h1>Permintaan akses ditolak</h1><p class="error">${escapeHtml(message)}</p>`, status);
}

/**
 * Sends the browser back to the client. A meta refresh, not a 3xx: a redirect that follows a form post would be held to
 * the site-wide `form-action 'self'`, which does not list the app's callback.
 */
function returnToClient(settings: OAuthSettings, redirectUri: string, params: Record<string, string>, state: string | null): Response {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (state !== null) url.searchParams.set("state", state);
  url.searchParams.set("iss", settings.issuer);
  const target = escapeHtml(url.toString());
  const { app } = OAUTH_CLIENTS[redirectKind(redirectUri)];
  return htmlPage(
    `Kembali ke ${app}`,
    `<h1>Kembali ke ${app}</h1><p>Jika halaman tidak berpindah sendiri, <a href="${target}">lanjutkan di sini</a>.</p>`,
    200,
    `<meta http-equiv="refresh" content="0;url=${target}">`,
  );
}

function consentPage(settings: OAuthSettings, pending: RequestPayload, requestToken: string, error: string | null, status = 200): Response {
  const client = findClient(settings, pending.c);
  const name = escapeHtml(client?.n ?? "Klien MCP");
  const app = OAUTH_CLIENTS[redirectKind(pending.r)];
  const destination = escapeHtml(new URL(pending.r).host);
  const body =
    `<h1>Izinkan ${app.app} ${app.writes === NO_WRITES ? "membaca" : "mengakses"} MelindaOS?</h1>` +
    (error ? `<p class="error">${escapeHtml(error)}</p>` : "") +
    `<p><strong>${app.app}</strong> (terdaftar sebagai "${name}") meminta akses <strong>${app.writes === NO_WRITES ? "baca saja" : "baca dan usul perubahan"}</strong> ke MCP MelindaOS RSIA Melinda. Yang bisa dibaca:</p>` +
    `<ul>${app.reads.map((item) => `<li>${item}</li>`).join("")}</ul>` +
    `<p>${app.writes}</p>` +
    `<p class="note">Setelah memilih, browser kembali ke <strong>${destination}</strong>. Akses bisa dicabut kapan saja dengan mengganti MELINDAOS_MCP_OAUTH_SECRET atau passcode Direktur.</p>` +
    `<p class="note">Halaman ini perlu sesi Direktur. Bila belum masuk, <a href="/director-login" target="_blank" rel="noopener">masuk di tab baru</a>, lalu kembali ke sini dan pilih Izinkan.</p>` +
    `<form method="post" action="${AUTHORIZE_PATH}"><input type="hidden" name="request" value="${escapeHtml(requestToken)}">` +
    `<button class="allow" type="submit" name="decision" value="allow">Izinkan</button>` +
    `<button class="deny" type="submit" name="decision" value="deny">Tolak</button></form>`;
  return htmlPage("Izinkan akses MCP MelindaOS", body, status, "", "same-origin");
}

/* ------------------------------------------------------------------ authorize */

/** GET: checks the request and shows the consent page. Public by design; nothing is granted here. */
export async function authorizeGet(request: Request): Promise<Response> {
  const settings = oauthSettings();
  if (!settings) return errorPage("OAuth MCP belum diaktifkan di server ini.", 404);
  await rateLimit(settings.config, `oauth-authorize:${clientAddress(request)}`, 60, 900);
  const query = new URL(request.url).searchParams;

  // Until client and redirect URI check out, errors stay on this page: never send the browser to an unknown address.
  const clientId = query.get("client_id") ?? "";
  const client = findClient(settings, clientId);
  if (!client) return errorPage("Klien OAuth tidak dikenal. Hapus lalu tambahkan lagi connector di aplikasi asal.", 400);
  const confidential = clientId === GEMINI_CLIENT_ID;
  const requested = query.get("redirect_uri");
  const redirectUri = confidential && requested === GEMINI_CALLBACK ? requested : allowedRedirectUri(requested);
  if (!redirectUri || !redirectRegistered(client.r, redirectUri)) return errorPage("Alamat callback tidak terdaftar untuk klien ini.", 400);

  const state = query.get("state");
  if (state !== null && state.length > MAX_STATE_LENGTH) return errorPage("Parameter state terlalu panjang.", 400);
  const fail = (code: string, description: string) => returnToClient(settings, redirectUri, { error: code, error_description: description }, state);

  if (query.get("response_type") !== "code") return fail("unsupported_response_type", "Hanya response_type=code.");
  const challenge = query.get("code_challenge") ?? "";
  const withoutPkce = confidential && !challenge && !query.get("code_challenge_method");
  if (!withoutPkce && (query.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge))) {
    return fail("invalid_request", "PKCE S256 wajib.");
  }
  const resource = query.get("resource");
  if (resource !== null && resource.replace(/\/+$/, "") !== settings.resource) return fail("invalid_target", "Resource bukan MCP MelindaOS.");

  const pending: RequestPayload = { c: clientId, r: redirectUri, cc: challenge, s: state, exp: now() + REQUEST_TTL };
  return consentPage(settings, pending, sign(settings.secret, "request", pending), null);
}

/**
 * POST: the Director's answer on the consent page. Needs the Director session and a same-origin form; the signed
 * request carries everything else, so nothing on the page can be swapped.
 */
export async function authorizePost(request: Request): Promise<Response> {
  let reviewerId: string;
  try {
    ({ reviewerId } = await requireHuman(request));
  } catch (error) {
    if (!(error instanceof DirectorApiError) || error.status !== 401) throw error;
    // Signed out: show the same consent page again with a note, so the Director can sign in and answer.
    const settings = oauthSettings();
    const form = settings ? await readForm(request).catch(() => null) : null;
    const token = form?.get("request") ?? "";
    const pending = settings && token ? verify<RequestPayload>(settings.secret, "request", token) : null;
    if (settings && pending) {
      return consentPage(settings, pending, token, "Anda belum masuk sebagai Direktur, atau sesi sudah berakhir. Masuk dulu, lalu pilih lagi.", 401);
    }
    throw error;
  }
  const settings = oauthSettings();
  if (!settings) return errorPage("OAuth MCP belum diaktifkan di server ini.", 404);
  if (request.headers.get("Origin") !== settings.config.origin) return errorPage("Permintaan tidak berasal dari halaman MelindaOS.", 403);

  let form: URLSearchParams;
  try {
    form = await readForm(request);
  } catch (error) {
    if (error instanceof OAuthError) return errorPage(error.message, error.status);
    throw error;
  }
  const pending = verify<RequestPayload>(settings.secret, "request", form.get("request"));
  if (!pending) return errorPage("Halaman persetujuan sudah kedaluwarsa. Ulangi dari aplikasi asal.", 400);
  const decision = form.get("decision");
  const clientTag = shortHash(pending.c).slice(0, 8);

  if (decision !== "allow") {
    logInfo("mcp_oauth_consent", { decision: "deny", client: clientTag });
    return returnToClient(settings, pending.r, { error: "access_denied", error_description: "Direktur menolak akses." }, pending.s);
  }
  const code = sign(settings.secret, "code", {
    c: shortHash(pending.c),
    r: pending.r,
    cc: pending.cc,
    sub: reviewerId,
    cv: credentialVersion(settings.config, redirectKind(pending.r)),
    jti: randomBytes(16).toString("hex"),
    exp: now() + CODE_TTL,
  } satisfies CodePayload);
  logInfo("mcp_oauth_consent", { decision: "allow", client: clientTag });
  return returnToClient(settings, pending.r, { code }, pending.s);
}

/* ------------------------------------------------------------------ token */

/** The client id and secret, from the form body or HTTP Basic: Gemini's admin form offers both. */
function clientCredentials(request: Request, form: URLSearchParams): { id: string; secret: string } {
  const body = { id: form.get("client_id") ?? "", secret: form.get("client_secret") ?? "" };
  if (body.id && body.secret) return body;
  const basic = request.headers.get("Authorization");
  if (basic?.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(basic.slice(6).trim(), "base64").toString("utf8");
      const separator = decoded.indexOf(":");
      const id = decodeURIComponent(separator < 0 ? decoded : decoded.slice(0, separator));
      const secret = separator < 0 ? "" : decodeURIComponent(decoded.slice(separator + 1));
      // A body that names another client than the header is a mix-up, not a login.
      return body.id && body.id !== id ? body : { id, secret };
    } catch {
      return body;
    }
  }
  return body;
}

function geminiSecretMatches(secret: string): boolean {
  const expected = geminiSecretHash();
  if (!expected || !secret) return false;
  return timingSafeEqual(Buffer.from(hashSecret(secret)), Buffer.from(expected));
}

function issueTokens(settings: OAuthSettings, kind: OAuthClientKind, clientHash: string, subject: string): Response {
  const base = { k: kind, c: clientHash, sub: subject, cv: credentialVersion(settings.config, kind), aud: settings.resource, scope: OAUTH_CLIENTS[kind].scope };
  const issued = now();
  const accessToken = sign(settings.secret, "access", { ...base, jti: randomBytes(16).toString("hex"), exp: issued + ACCESS_TTL } satisfies TokenPayload);
  const refreshToken = sign(settings.secret, "refresh", { ...base, jti: randomBytes(16).toString("hex"), exp: issued + (kind === "gemini" ? CONFIDENTIAL_REFRESH_TTL : REFRESH_TTL) } satisfies TokenPayload);
  return oauthJson({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refreshToken, scope: base.scope });
}

export async function tokenEndpoint(request: Request): Promise<Response> {
  try {
    const settings = requireSettings();
    await rateLimit(settings.config, `oauth-token:${clientAddress(request)}`, 60, 60);
    const form = await readForm(request);
    const { id: clientId, secret } = clientCredentials(request, form);
    const confidential = clientId === GEMINI_CLIENT_ID;
    if (confidential && !geminiSecretMatches(secret)) {
      logInfo("mcp_jesse_secret_rejected", secret ? { fingerprint: hashSecret(secret).slice(0, 8) } : { reason: "missing" });
      throw new OAuthError(401, "invalid_client", "Client secret tidak cocok.");
    }
    if (!findClient(settings, clientId)) throw new OAuthError(401, "invalid_client", "Klien OAuth tidak dikenal.");
    const clientHash = shortHash(clientId);
    const grant = form.get("grant_type");

    if (grant === "authorization_code") {
      const code = verify<CodePayload>(settings.secret, "code", form.get("code"));
      if (!code || code.c !== clientHash || code.r !== form.get("redirect_uri")) throw new OAuthError(400, "invalid_grant", "Kode otorisasi tidak valid.");
      // An empty challenge exists only for the confidential client; a verifier it then sends was never bound to this code.
      const proven = confidential && !code.cc ? !form.get("code_verifier") : pkceMatches(form.get("code_verifier"), code.cc);
      if (!proven) throw new OAuthError(400, "invalid_grant", "code_verifier tidak cocok.");
      if (code.sub !== settings.config.reviewerId || code.cv !== credentialVersion(settings.config, redirectKind(code.r))) throw new OAuthError(400, "invalid_grant", "Persetujuan sudah tidak berlaku.");
      if (!(await spendOnce(settings, `oauth-code:${code.jti}`, CODE_TTL * 2))) throw new OAuthError(400, "invalid_grant", "Kode otorisasi sudah dipakai.");
      logInfo("mcp_oauth_token", { grant: "authorization_code", client: clientHash.slice(0, 8) });
      return issueTokens(settings, redirectKind(code.r), clientHash, code.sub);
    }

    if (grant === "refresh_token") {
      const refresh = verify<TokenPayload>(settings.secret, "refresh", form.get("refresh_token"));
      const kind = refresh && tokenKind(refresh);
      if (!refresh || !kind || refresh.c !== clientHash || refresh.aud !== settings.resource) throw new OAuthError(400, "invalid_grant", "Refresh token tidak valid.");
      if (refresh.sub !== settings.config.reviewerId || refresh.cv !== credentialVersion(settings.config, kind)) throw new OAuthError(400, "invalid_grant", "Persetujuan sudah tidak berlaku.");
      if (!confidential && !(await spendOnce(settings, `oauth-refresh:${refresh.jti}`, REFRESH_TTL))) throw new OAuthError(400, "invalid_grant", "Refresh token sudah dipakai.");
      logInfo("mcp_oauth_token", { grant: "refresh_token", client: clientHash.slice(0, 8) });
      return issueTokens(settings, kind, clientHash, refresh.sub);
    }

    throw new OAuthError(400, "unsupported_grant_type", "Hanya authorization_code dan refresh_token.");
  } catch (error) {
    if (error instanceof OAuthError) return oauthErrorResponse(error);
    throw error;
  }
}
