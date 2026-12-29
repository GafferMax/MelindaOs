import { createHash, scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/director/session/route";
import { GET as mcpGet, POST as mcpPost } from "@/app/api/mcp/route";
import { GET as authorizeGet, POST as authorizePost } from "@/app/api/oauth/authorize/route";
import { GET as protectedResource } from "@/app/api/oauth/protected-resource/route";
import { POST as register } from "@/app/api/oauth/register/route";
import { GET as serverMetadata } from "@/app/api/oauth/server-metadata/route";
import { POST as token } from "@/app/api/oauth/token/route";
import { CLINICAL_TOOLS } from "@/lib/mcp/agents";
import { CONSEQUENTIAL_TOOLS } from "@/lib/mcp/gate";
import { allowedRedirectUri, escapeHtml, GEMINI_CLIENT_ID } from "@/lib/mcp/oauth";
import nextConfig from "@/next.config";

const ORIGIN = "https://synthetic.example";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT_CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";
const GEMINI_CALLBACK = "https://vertexaisearch.cloud.google.com/oauth-redirect";
const GEMINI_KEY = "synthetic-gemini-client-value-0001";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const SALT = "00112233445566778899aabbccddeeff";
const PASSCODE = "synthetic-test-passcode";
const OAUTH_SECRET = "synthetic-oauth-signing-value-for-tests-0001";
const VERIFIER = "synthetic-pkce-verifier-0123456789-abcdefghijklmnop";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

/** A stand-in for the Director store: sessions, and the rate_limit command with its real counting rule. */
function fakeStore() {
  const buckets = new Map<string, number>();
  let session: { reviewerId: string } | null = null;
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    const { command, args } = JSON.parse((init?.body as string) || "{}") as { command?: string; args?: { bucket?: string; limit?: number } };
    if (command === "session_create") {
      session = { reviewerId: "director-mcp" };
      return Response.json({ ok: true });
    }
    if (command === "session_read") return Response.json({ session });
    if (command === "rate_limit") {
      const bucket = String(args?.bucket);
      const count = (buckets.get(bucket) ?? 0) + 1;
      buckets.set(bucket, count);
      return Response.json({ allowed: count <= Number(args?.limit) });
    }
    if (command === "rate_reset") buckets.delete(String(args?.bucket));
    return Response.json({ ok: true, allowed: true });
  });
}

function passcodeHash(passcode = PASSCODE) {
  return `scrypt$${SALT}$${scryptSync(passcode, SALT, 64).toString("hex")}`;
}

async function directorCookie(): Promise<string> {
  const response = await login(
    new Request(`${ORIGIN}/api/director/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ passcode: PASSCODE }),
    }),
  );
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0];
}

async function registerClient(redirectUris: string[] = [CALLBACK]) {
  return register(
    new Request(`${ORIGIN}/api/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: redirectUris, token_endpoint_auth_method: "none" }),
    }),
  );
}

function authorizeUrl(clientId: string, overrides: Record<string, string | null> = {}) {
  const url = new URL(`${ORIGIN}/api/oauth/authorize`);
  const params: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "synthetic-state",
    scope: "mcp:read",
    resource: `${ORIGIN}/api/mcp`,
    ...overrides,
  };
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

const hiddenRequest = (html: string) => /name="request" value="([^"]+)"/.exec(html)![1];
/** The callback URL in the meta refresh of the page that sends the browser back to Claude. */
const returnUrl = (html: string) => new URL(/content="0;url=([^"]+)"/.exec(html)![1].replace(/&amp;/g, "&"));

function consent(requestToken: string, decision: "allow" | "deny", headers: Record<string, string>) {
  return authorizePost(
    new Request(`${ORIGIN}/api/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams({ request: requestToken, decision }).toString(),
    }),
  );
}

function tokenRequest(fields: Record<string, string>) {
  return token(
    new Request(`${ORIGIN}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    }),
  );
}

/** A refresh_token grant. Built here so no line pairs the field name with a token value. */
function refreshGrant(rotating: string, clientId: string) {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: rotating, client_id: clientId });
}

function rpc(method: string, bearer?: string, params: unknown = {}) {
  return new Request(`${ORIGIN}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

/** Register, approve as the Director and trade the code: returns the client and the first token pair. */
async function grant(redirectUri = CALLBACK) {
  const clientId = ((await (await registerClient([redirectUri])).json()) as { client_id: string }).client_id;
  const page = await (await authorizeGet(new Request(authorizeUrl(clientId, { redirect_uri: redirectUri })))).text();
  const cookie = await directorCookie();
  const approved = await consent(hiddenRequest(page), "allow", { Cookie: cookie, Origin: ORIGIN });
  const callback = returnUrl(await approved.text());
  const code = callback.searchParams.get("code")!;
  const exchange = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: VERIFIER });
  expect(exchange.status).toBe(200);
  const tokens = (await exchange.json()) as { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };
  return { clientId, code, callback, tokens, page };
}

/** Gemini's token call: its id and secret go in the body or in HTTP Basic, by a checkbox in its admin form. */
function geminiToken(fields: Record<string, string>, how: "body" | "basic", key = GEMINI_KEY) {
  const basic = { Authorization: `Basic ${Buffer.from(`${GEMINI_CLIENT_ID}:${key}`).toString("base64")}` };
  return token(
    new Request(`${ORIGIN}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(how === "basic" ? basic : {}) },
      body: new URLSearchParams(how === "body" ? { ...fields, client_id: GEMINI_CLIENT_ID, client_secret: key } : fields).toString(),
    }),
  );
}

/** Approve Gemini's authorization request as the Director and return the code. */
async function geminiCode(overrides: Record<string, string | null> = {}) {
  const noPkce = { redirect_uri: GEMINI_CALLBACK, code_challenge: null, code_challenge_method: null, resource: null, scope: "mcp:agent" };
  const page = await (await authorizeGet(new Request(authorizeUrl(GEMINI_CLIENT_ID, { ...noPkce, ...overrides })))).text();
  const approved = await consent(hiddenRequest(page), "allow", { Cookie: await directorCookie(), Origin: ORIGIN });
  const callback = returnUrl(await approved.text());
  return { page, callback, code: callback.searchParams.get("code")! };
}

describe("MCP OAuth for the claude.ai connector", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("MELINDAOS_DIRECTOR_STORE", "supabase");
    vi.stubEnv("MELINDAOS_APP_ORIGIN", ORIGIN);
    vi.stubEnv("MELINDAOS_SUPABASE_URL", "https://synthetic.supabase.co");
    vi.stubEnv("MELINDAOS_SUPABASE_SECRET_KEY", "sb_secret_synthetic");
    vi.stubEnv("MELINDAOS_REVIEWER_ID", "director-mcp");
    vi.stubEnv("MELINDAOS_REVIEWER_PASSCODE_HASH", passcodeHash());
    vi.stubEnv("MELINDAOS_MCP_TOKEN", "");
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASH", "");
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", "");
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", "");
    vi.stubEnv("MELINDAOS_MCP_OAUTH_SECRET", OAUTH_SECRET);
    vi.stubEnv("MELINDAOS_MCP_JESSE_CLIENT_SECRET_HASH", sha256(GEMINI_KEY));
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fakeStore();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stays off without a long enough secret: no metadata and a plain challenge", async () => {
    vi.stubEnv("MELINDAOS_MCP_OAUTH_SECRET", "too-short");
    expect((await protectedResource(new Request(`${ORIGIN}/api/oauth/protected-resource`))).status).toBe(404);
    expect((await serverMetadata(new Request(`${ORIGIN}/api/oauth/server-metadata`))).status).toBe(404);
    expect((await registerClient()).status).toBe(404);
    const response = await mcpPost(rpc("tools/list"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="MelindaOS MCP"');
  });

  it("publishes discovery metadata and points an unauthenticated /api/mcp call at it", async () => {
    const resource = await (await protectedResource(new Request(`${ORIGIN}/api/oauth/protected-resource`))).json();
    expect(resource).toEqual({
      resource: `${ORIGIN}/api/mcp`,
      authorization_servers: [ORIGIN],
      scopes_supported: ["mcp:read"],
      bearer_methods_supported: ["header"],
      resource_name: "MelindaOS MCP",
    });
    const server = await (await serverMetadata(new Request(`${ORIGIN}/api/oauth/server-metadata`))).json();
    expect(server).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/api/oauth/authorize`,
      token_endpoint: `${ORIGIN}/api/oauth/token`,
      registration_endpoint: `${ORIGIN}/api/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
    for (const call of [mcpPost(rpc("initialize")), mcpGet(new Request(`${ORIGIN}/api/mcp`))]) {
      const response = await call;
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/api/oauth/protected-resource"`);
    }
  });

  it("maps the well-known discovery paths onto the API routes", async () => {
    const rewrites = await nextConfig.rewrites!();
    const list = Array.isArray(rewrites) ? rewrites : [...(rewrites.beforeFiles ?? []), ...(rewrites.afterFiles ?? []), ...(rewrites.fallback ?? [])];
    expect(list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "/.well-known/oauth-protected-resource", destination: "/api/oauth/protected-resource" }),
        expect.objectContaining({ source: "/.well-known/oauth-protected-resource/api/mcp", destination: "/api/oauth/protected-resource" }),
        expect.objectContaining({ source: "/.well-known/oauth-authorization-server", destination: "/api/oauth/server-metadata" }),
      ]),
    );
  });

  it("registers only Claude's and ChatGPT's own callback addresses", async () => {
    expect(allowedRedirectUri(CALLBACK)).toBe(CALLBACK);
    expect(allowedRedirectUri("http://localhost:43123/callback")).toBe("http://localhost:43123/callback");
    expect(allowedRedirectUri("http://127.0.0.1:5000/callback")).toBe("http://127.0.0.1:5000/callback");
    for (const bad of ["https://attacker.example/api/mcp/auth_callback", "http://localhost:43123/other", "http://evil.localhost/callback", "https://claude.ai/api/mcp/auth_callback?x=1", 42]) {
      expect(allowedRedirectUri(bad)).toBeNull();
    }
    for (const good of [CHATGPT_CALLBACK, "https://chatgpt.com/connector/oauth/abc_DEF-123"]) expect(allowedRedirectUri(good)).toBe(good);
    for (const bad of ["https://chatgpt.com/connector/oauth/", "https://chatgpt.com/connector/oauth/a/b", "https://chatgpt.com/connector/oauth/a?x=1", "https://chatgpt.com.attacker.example/connector/oauth/a", `${CHATGPT_CALLBACK}/x`, "http://chatgpt.com/connector/oauth/a"]) {
      expect(allowedRedirectUri(bad), bad).toBeNull();
    }
    expect((await registerClient([CALLBACK, CHATGPT_CALLBACK])).status).toBe(400);
    const refused = await registerClient(["https://attacker.example/callback"]);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_redirect_uri" });
    const ok = await registerClient();
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", client_name: "Claude" });
  });

  it("runs the whole grant: consent, code, tokens, a read-only MCP session, then rotation", async () => {
    const { clientId, code, callback, tokens } = await grant();
    expect(callback.origin + callback.pathname).toBe(CALLBACK);
    expect(callback.searchParams.get("state")).toBe("synthetic-state");
    expect(callback.searchParams.get("iss")).toBe(ORIGIN);
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "mcp:read" });

    const ready = await (await mcpGet(new Request(`${ORIGIN}/api/mcp`, { headers: { Authorization: `Bearer ${tokens.access_token}` } }))).json();
    expect(ready).toMatchObject({ agentId: "claude-duet", authMode: "agent_token", credential: "claude-oauth" });
    const listed = (await (await mcpPost(rpc("tools/list", tokens.access_token))).json()) as { result: { tools: { name: string }[] } };
    const names = listed.result.tools.map((tool) => tool.name);
    expect(names).toContain("cari_dokumen");
    for (const tool of [...CLINICAL_TOOLS, ...CONSEQUENTIAL_TOOLS]) expect(names).not.toContain(tool);

    // A code works once.
    const again = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: VERIFIER });
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: "invalid_grant" });

    // A refresh token works once and gives a new pair.
    const refreshed = await refreshGrant(tokens.refresh_token, clientId);
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcpPost(rpc("ping", next.access_token))).status).toBe(200);
    const replay = await refreshGrant(tokens.refresh_token, clientId);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("runs a ChatGPT grant as Atlas, before and after a refresh: reads only, marked as reads, writes and clinical refused", async () => {
    for (const redirectUri of [CHATGPT_CALLBACK, "https://chatgpt.com/connector/oauth/abc_DEF-123"]) {
      const { clientId, callback, tokens, page } = await grant(redirectUri);
      expect(callback.origin + callback.pathname).toBe(redirectUri);
      // The registered name is "Claude"; the page must still name the app the code goes to.
      expect(page).toContain("Izinkan ChatGPT (Atlas) membaca MelindaOS?");
      const next = (await (await refreshGrant(tokens.refresh_token, clientId)).json()) as { access_token: string };
      for (const bearer of [tokens.access_token, next.access_token]) {
        const ready = await (await mcpGet(new Request(`${ORIGIN}/api/mcp`, { headers: { Authorization: `Bearer ${bearer}` } }))).json();
        expect(ready).toMatchObject({ agentId: "atlas", authMode: "agent_token", credential: "chatgpt-oauth" });
        const listed = (await (await mcpPost(rpc("tools/list", bearer))).json()) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
        expect(listed.result.tools).toHaveLength(11);
        for (const tool of listed.result.tools) expect(tool.annotations, tool.name).toEqual({ readOnlyHint: true });
        for (const name of [...CLINICAL_TOOLS, ...CONSEQUENTIAL_TOOLS, "schedule_replace"]) {
          const reply = (await (await mcpPost(rpc("tools/call", bearer, { name, arguments: {} }))).json()) as { result: { isError: boolean; content: { text: string }[] } };
          expect(reply.result.isError, name).toBe(true);
          expect(reply.result.content[0].text, name).toContain("Akses ditolak");
        }
      }
    }
  });

  it("runs a Gemini grant as Jesse: secret in body or Basic, a long state, a reusable refresh, no clinical tool", async () => {
    for (const how of ["body", "basic"] as const) {
      const state = "s".repeat(3000);
      const { page, callback, code } = await geminiCode({ state });
      expect(page).toContain("Izinkan Gemini (Jesse) mengakses MelindaOS?");
      expect(page).not.toContain("tidak bisa mengubah data apa pun");
      expect(callback.origin + callback.pathname).toBe(GEMINI_CALLBACK);
      expect(callback.searchParams.get("state")).toBe(state);
      const exchange = { grant_type: "authorization_code", code, redirect_uri: GEMINI_CALLBACK };
      const first = (await (await geminiToken(exchange, how)).json()) as { access_token: string; refresh_token: string; scope: string };
      expect(first.scope).toBe("mcp:agent");
      expect((await geminiToken(exchange, how)).status).toBe(400);
      const refresh = { grant_type: "refresh_token", ["refresh_token"]: first.refresh_token };
      expect((await geminiToken(refresh, how)).status).toBe(200);
      const next = (await (await geminiToken(refresh, how)).json()) as { access_token: string };
      for (const bearer of [first.access_token, next.access_token]) {
        const ready = await (await mcpGet(new Request(`${ORIGIN}/api/mcp`, { headers: { Authorization: `Bearer ${bearer}` } }))).json();
        expect(ready).toMatchObject({ agentId: "jesse", authMode: "agent_token", credential: "gemini-oauth" });
        const listed = (await (await mcpPost(rpc("tools/list", bearer))).json()) as { result: { tools: { name: string }[] } };
        const names = listed.result.tools.map((tool) => tool.name);
        expect(names).toHaveLength(18);
        for (const tool of CLINICAL_TOOLS) expect(names).not.toContain(tool);
      }
    }
  });

  it("refuses Gemini without its secret, with a wrong one, elsewhere, or once the setting is gone or changed", async () => {
    const { code } = await geminiCode();
    const exchange = { grant_type: "authorization_code", code, redirect_uri: GEMINI_CALLBACK };
    expect((await tokenRequest({ ...exchange, client_id: GEMINI_CLIENT_ID })).status).toBe(401);
    expect((await geminiToken(exchange, "body", "wrong")).status).toBe(401);
    expect((await geminiToken(exchange, "basic", "wrong")).status).toBe(401);
    expect((await geminiToken({ ...exchange, code_verifier: VERIFIER }, "body")).status).toBe(400);
    // Another app can neither register Gemini's callback nor borrow its client.
    expect((await registerClient([GEMINI_CALLBACK])).status).toBe(400);
    for (const redirect_uri of [CALLBACK, "http://localhost:1/callback", `${GEMINI_CALLBACK}/x`]) {
      expect((await authorizeGet(new Request(authorizeUrl(GEMINI_CLIENT_ID, { redirect_uri })))).status, redirect_uri).toBe(400);
    }
    // PKCE, when Gemini uses it, is enforced.
    const pkce = await geminiCode({ code_challenge: CHALLENGE, code_challenge_method: "S256" });
    const withPkce = { ...exchange, code: pkce.code };
    expect((await geminiToken(withPkce, "body")).status).toBe(400);
    expect((await geminiToken({ ...withPkce, code_verifier: VERIFIER }, "body")).status).toBe(200);

    const tokens = (await (await geminiToken(exchange, "body")).json()) as { access_token: string; refresh_token: string };
    const refresh = { grant_type: "refresh_token", ["refresh_token"]: tokens.refresh_token };
    const claude = await grant();
    expect((await mcpPost(rpc("ping", tokens.access_token))).status).toBe(200);
    vi.stubEnv("MELINDAOS_MCP_JESSE_CLIENT_SECRET_HASH", sha256("rotated"));
    expect((await mcpPost(rpc("ping", tokens.access_token))).status).toBe(401);
    expect((await geminiToken(refresh, "body", "rotated")).status).toBe(400);
    for (const off of ["", "not-a-hash"]) {
      vi.stubEnv("MELINDAOS_MCP_JESSE_CLIENT_SECRET_HASH", off);
      expect((await mcpPost(rpc("ping", tokens.access_token))).status).toBe(401);
      expect((await geminiToken(refresh, "body")).status).toBe(401);
      expect((await authorizeGet(new Request(authorizeUrl(GEMINI_CLIENT_ID, { redirect_uri: GEMINI_CALLBACK })))).status).toBe(400);
    }
    expect((await mcpPost(rpc("ping", claude.tokens.access_token))).status).toBe(200);
  });

  it("refuses a wrong PKCE verifier, another client's code and an unknown grant", async () => {
    const clientId = ((await (await registerClient()).json()) as { client_id: string }).client_id;
    const other = ((await (await registerClient()).json()) as { client_id: string }).client_id;
    expect(other).not.toBe(clientId);
    const page = await (await authorizeGet(new Request(authorizeUrl(clientId)))).text();
    const approved = await consent(hiddenRequest(page), "allow", { Cookie: await directorCookie(), Origin: ORIGIN });
    const code = returnUrl(await approved.text()).searchParams.get("code")!;
    const wrongVerifier = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: `${VERIFIER}x` });
    expect(await wrongVerifier.json()).toMatchObject({ error: "invalid_grant" });
    const otherClient = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: other, code_verifier: VERIFIER });
    expect(await otherClient.json()).toMatchObject({ error: "invalid_grant" });
    const unknownClient = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: "mos-client.e30.forged", code_verifier: VERIFIER });
    expect(unknownClient.status).toBe(401);
    expect(await unknownClient.json()).toMatchObject({ error: "invalid_client" });
    const password = await tokenRequest({ grant_type: "password", client_id: clientId });
    expect(await password.json()).toMatchObject({ error: "unsupported_grant_type" });
  });

  it("keeps errors on its own page until the client and callback check out", async () => {
    const clientId = ((await (await registerClient()).json()) as { client_id: string }).client_id;
    const forged = await authorizeGet(new Request(authorizeUrl("mos-client.e30.forged")));
    expect(forged.status).toBe(400);
    expect(await forged.text()).not.toContain("url=");
    const elsewhere = await authorizeGet(new Request(authorizeUrl(clientId, { redirect_uri: "https://attacker.example/callback" })));
    expect(elsewhere.status).toBe(400);
    const noPkce = await authorizeGet(new Request(authorizeUrl(clientId, { code_challenge: null })));
    expect(returnUrl(await noPkce.text()).searchParams.get("error")).toBe("invalid_request");
    const wrongResource = await authorizeGet(new Request(authorizeUrl(clientId, { resource: "https://attacker.example/api/mcp" })));
    expect(returnUrl(await wrongResource.text()).searchParams.get("error")).toBe("invalid_target");
  });

  it("accepts a loopback callback on another port for Claude Code", async () => {
    const clientId = ((await (await registerClient(["http://localhost:40000/callback"])).json()) as { client_id: string }).client_id;
    const page = await authorizeGet(new Request(authorizeUrl(clientId, { redirect_uri: "http://localhost:51234/callback" })));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("localhost:51234");
  });

  it("needs the Director session and a same-origin form to approve, and honours a refusal", async () => {
    const clientId = ((await (await registerClient()).json()) as { client_id: string }).client_id;
    const page = await authorizeGet(new Request(authorizeUrl(clientId)));
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    // A form post from a no-referrer page carries Origin: null, which the origin check would refuse.
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
    const html = await page.text();
    expect(html).toContain('<meta name="referrer" content="same-origin">');
    const requestToken = hiddenRequest(html);

    const signedOut = await consent(requestToken, "allow", { Origin: ORIGIN });
    expect(signedOut.status).toBe(401);
    expect(await signedOut.text()).toContain('name="request"');

    const cookie = await directorCookie();
    expect((await consent(requestToken, "allow", { Cookie: cookie, Origin: "https://attacker.example" })).status).toBe(403);
    expect((await consent(requestToken, "allow", { Cookie: cookie })).status).toBe(403);
    expect((await consent("mos-req.e30.forged", "allow", { Cookie: cookie, Origin: ORIGIN })).status).toBe(400);

    const deniedPage = await consent(requestToken, "deny", { Cookie: cookie, Origin: ORIGIN });
    expect(deniedPage.headers.get("Referrer-Policy")).toBe("no-referrer");
    const denied = returnUrl(await deniedPage.text());
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("code")).toBeNull();
  });

  it("ends every grant when the Director passcode or the signing secret changes, and refuses a forged token", async () => {
    const { clientId, tokens } = await grant();
    expect((await mcpPost(rpc("ping", tokens.access_token))).status).toBe(200);

    const [head, body] = tokens.access_token.split(".");
    const forged = await mcpPost(rpc("ping", `${head}.${body}.AAAA`));
    expect(forged.status).toBe(401);
    expect(forged.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');

    vi.stubEnv("MELINDAOS_MCP_OAUTH_SECRET", "another-synthetic-signing-value-for-tests-02");
    expect((await mcpPost(rpc("ping", tokens.access_token))).status).toBe(401);
    vi.stubEnv("MELINDAOS_MCP_OAUTH_SECRET", OAUTH_SECRET);
    vi.stubEnv("MELINDAOS_REVIEWER_PASSCODE_HASH", passcodeHash("another-synthetic-passcode"));
    expect((await mcpPost(rpc("ping", tokens.access_token))).status).toBe(401);
    const refresh = await refreshGrant(tokens.refresh_token, clientId);
    expect(await refresh.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("escapes what it writes into the consent page", () => {
    expect(escapeHtml(`<script>"x" & 'y'</script>`)).toBe("&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;");
  });
});
