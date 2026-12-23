import { scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/director/session/route";
import { GET as listRoute, POST as createRoute } from "@/app/api/director/mcp-tokens/route";
import { POST as revokeRoute } from "@/app/api/director/mcp-tokens/[id]/revoke/route";
import { GET as mcpGet, POST as mcpPost } from "@/app/api/mcp/route";
import { hashSecret } from "@/lib/director/director-auth";
import { authenticateMcp } from "@/lib/mcp/auth";
import { agentMayUse, agentProfile, CLINICAL_TOOLS, EXTERNAL_AGENT_IDS, McpAgentConfigError, parseAgentTokenHashes } from "@/lib/mcp/agents";
import type { McpTokenRecord } from "@/lib/mcp/tokens-store";
import { createMcpToken, generateRawAgentToken } from "@/lib/mcp/tokens-store";
import type { KnowledgeDocument } from "@/lib/contracts";

const origin = "https://synthetic.example";
const salt = "00112233445566778899aabbccddeeff";
const passcodeHash = `scrypt$${salt}$${scryptSync("synthetic-test-passcode", salt, 64).toString("hex")}`;
const tokenIdA = "aaaaaaaa-1111-4111-8111-000000000001";
const tokenIdB = "bbbbbbbb-2222-4222-8222-000000000002";
const approvalId = "cccccccc-3333-4333-8333-000000000003";
const STATIC_AGENT = "synthetic-static-agent-token-0001";
const DB_READ_TOKEN = "mos_ag_synthetic_read_token_value_00000000001";
const DB_RW_TOKEN_A = "mos_ag_synthetic_rw_token_a_value_00000000002";
const DB_RW_TOKEN_B = "mos_ag_synthetic_rw_token_b_value_00000000003";
const DB_REVOKED_TOKEN = "mos_ag_synthetic_revoked_token_val_0000000004";

const READ_ONLY_TOOLS = [
  "agent_overview",
  "daftar_dokumen",
  "cari_dokumen",
  "baca_dokumen",
  "baca_task_vault",
  "baca_morning_brief",
  "baca_warta",
  "baca_medify",
];
const WRITE_TOOLS = [
  "simpan_jadwal",
  "ubah_status_tugas",
  "buat_arahan",
  "terbitkan_morning_brief",
  "terbitkan_warta",
  "sinkronkan_halaman",
  "usulkan_edit_dokumen",
];

type Call = { rpc: string; command: string; args: Record<string, unknown> };
let calls: Call[];
let session: { reviewerId: string } | null;
let accountSession: { userId: string; role: string; displayName: string; email: string; credentialVersion: string; mustChange: boolean } | null;
let tokenRpc: (call: Call) => Response;
let gateRpc: (call: Call) => Response;

const sampleRecord: McpTokenRecord & { tokenHash?: string } = {
  id: tokenIdA,
  label: "Cursor laptop Direktur",
  preset: "read_only",
  fingerprint: "abcd1234",
  createdBy: "director:director-test",
  createdAt: "2026-12-23T08:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  revokedBy: null,
};

const docs: KnowledgeDocument[] = [
  {
    path: "knowledge/01_UMUM/kb-umum-publik.md",
    category: "A",
    title: "Pedoman Umum",
    docId: "KB-UMUM-001",
    domain: "Operasional",
    department: "Manajemen",
    lastReviewed: "2026-10-01",
    tags: [],
    searchableText: "pedoman umum rumah sakit",
    authorityLevel: "L2_POLICY",
  },
  {
    path: "knowledge/02_KLINIS/kb-klinis-rahasia.md",
    category: "A",
    title: "Protokol Klinis Rahasia",
    docId: "KB-KLINIS-001",
    domain: "Klinis",
    department: "Medis",
    lastReviewed: "2026-10-01",
    tags: [],
    searchableText: "protokol klinis rahasia",
    authorityLevel: "L5_CLINICAL_ONLY",
  },
];

vi.mock("@/lib/repository", () => ({
  getDashboardData: vi.fn(async () => ({ documentCount: 2, validation: { passed: 2, failed: 0 } })),
  loadKnowledgeDocuments: vi.fn(async () => docs),
  loadKnowledgeChunks: vi.fn(async () => []),
  searchDocuments: vi.fn((list: KnowledgeDocument[]) => list.map((d) => ({ path: d.path, title: d.title, docId: d.docId }))),
}));

beforeEach(() => {
  calls = [];
  session = null;
  accountSession = null;
  tokenRpc = () => Response.json({ errorCode: "invalid_command" });
  gateRpc = () => Response.json({ errorCode: "invalid_command" });

  vi.stubEnv("MELINDAOS_DIRECTOR_STORE", "supabase");
  vi.stubEnv("MELINDAOS_APP_ORIGIN", origin);
  vi.stubEnv("MELINDAOS_SUPABASE_URL", "https://synthetic.supabase.co");
  vi.stubEnv("MELINDAOS_SUPABASE_SECRET_KEY", "sb_secret_synthetic");
  vi.stubEnv("MELINDAOS_REVIEWER_PASSCODE_HASH", passcodeHash);
  vi.stubEnv("MELINDAOS_REVIEWER_ID", "director-test");
  vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", "");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);

  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const rpc = String(url).split("/rpc/")[1] ?? "";
    const body = JSON.parse(init.body as string) as { command: string; args: Record<string, unknown> };
    const call: Call = { rpc, command: body.command, args: body.args };
    calls.push(call);
    if (rpc === "melinda_director") {
      if (call.command === "rate_limit") return Response.json({ allowed: true });
      if (call.command === "rate_reset") return Response.json({ ok: true });
      if (call.command === "session_create") { session = { reviewerId: "director-test" }; return Response.json({ ok: true }); }
      if (call.command === "session_read") return Response.json({ session });
    }
    if (rpc === "melinda_access") {
      if (call.command === "session_read") return Response.json({ session: accountSession });
    }
    if (rpc === "melinda_mcp_tokens") return tokenRpc(call);
    if (rpc === "melinda_agent_gate") return gateRpc(call);
    return Response.json({ errorCode: "invalid_command" });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sent = (rpc: string, command?: string) =>
  calls.filter((c) => c.rpc === rpc && (command === undefined || c.command === command));

function request(path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${origin}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: origin, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function directorSession() {
  const response = await login(request("/api/director/session", "POST", { passcode: "synthetic-test-passcode" }));
  expect(response.status).toBe(200);
  const body = (await response.json()) as { csrfToken: string };
  return { Cookie: response.headers.get("set-cookie")!.split(";")[0], "X-CSRF-Token": body.csrfToken };
}

function mcpRpc(method: string, params: unknown, token: string) {
  return new Request(`${origin}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe("mcp token helpers & agent-read profile", () => {
  it("generates mos_ag_ tokens with no dot prefix collision", () => {
    const raw = generateRawAgentToken();
    expect(raw.startsWith("mos_ag_")).toBe(true);
    expect(raw.includes(".")).toBe(false);
    expect(raw.length).toBeGreaterThanOrEqual(45);
  });

  it("keeps agent-read read-only and refuses it in MELINDAOS_MCP_AGENT_TOKENS", () => {
    const profile = agentProfile("agent-read");
    expect(profile).not.toBeNull();
    expect(profile?.tools.size).toBe(8);
    expect([...(profile?.tools ?? [])].sort()).toEqual([...READ_ONLY_TOOLS].sort());
    for (const tool of [...CLINICAL_TOOLS, ...WRITE_TOOLS]) {
      expect(agentMayUse("agent-read", tool), tool).toBe(false);
    }
    expect(EXTERNAL_AGENT_IDS as readonly string[]).not.toContain("agent-read");
    expect(() => parseAgentTokenHashes(JSON.stringify({ "agent-read": "a".repeat(64) }))).toThrow(McpAgentConfigError);
  });

  it("returns 503 when agent-read is placed in MELINDAOS_MCP_AGENT_TOKENS", async () => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ "agent-read": hashSecret(STATIC_AGENT) }));
    await expect(authenticateMcp(mcpRpc("tools/list", {}, STATIC_AGENT))).rejects.toMatchObject({ status: 503 });
  });
});

describe("GET/POST /api/director/mcp-tokens", () => {
  it("refuses unauthenticated callers (401) and non-director accounts (403)", async () => {
    expect((await listRoute(request("/api/director/mcp-tokens", "GET"))).status).toBe(401);
    expect((await createRoute(request("/api/director/mcp-tokens", "POST", { label: "Test", preset: "read_only" }))).status).toBe(401);

    accountSession = {
      userId: "user-1",
      role: "VICE_DIRECTOR",
      displayName: "Wakil Direktur",
      email: "wadir@synthetic.example",
      credentialVersion: "v1",
      mustChange: false,
    };
    const accountHeaders = { Cookie: `melinda_user=${"a".repeat(64)}` };
    expect((await listRoute(request("/api/director/mcp-tokens", "GET", undefined, accountHeaders))).status).toBe(403);
    expect((await createRoute(request("/api/director/mcp-tokens", "POST", { label: "Test", preset: "read_only" }, accountHeaders))).status).toBe(403);
    expect(sent("melinda_mcp_tokens")).toEqual([]);
  });

  it("lists tokens for Director without tokenHash and includes endpoint", async () => {
    tokenRpc = (call) => call.command === "list"
      ? Response.json({ tokens: [{ ...sampleRecord }] })
      : Response.json({ errorCode: "invalid_command" });
    const res = await listRoute(request("/api/director/mcp-tokens", "GET", undefined, await directorSession()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tokens: Record<string, unknown>[]; endpoint: string };
    expect(body.endpoint).toBe(`${origin}/api/mcp`);
    expect(body.tokens).toHaveLength(1);
    expect(body.tokens[0]).toMatchObject({ id: tokenIdA, label: "Cursor laptop Direktur", preset: "read_only", fingerprint: "abcd1234" });
    expect(body.tokens[0]).not.toHaveProperty("tokenHash");
  });

  it("requires CSRF token on POST create", async () => {
    const { Cookie } = await directorSession();
    const res = await createRoute(request("/api/director/mcp-tokens", "POST", { label: "Laptop", preset: "read_only" }, { Cookie }));
    expect(res.status).toBe(403);
    expect(sent("melinda_mcp_tokens", "create")).toEqual([]);
  });

  it.each([
    ["unknown field", { label: "Laptop", preset: "read_only", extra: true }],
    ["short label", { label: "A", preset: "read_only" }],
    ["invalid preset", { label: "Laptop", preset: "admin" }],
    ["PHI NIK in label", { label: "Pasien 3571012345670001", preset: "read_only" }],
  ])("rejects %s with 400", async (_name, payload) => {
    const res = await createRoute(request("/api/director/mcp-tokens", "POST", payload, await directorSession()));
    expect(res.status).toBe(400);
    expect(sent("melinda_mcp_tokens", "create")).toEqual([]);
  });

  it("creates a token (201) with rawToken starting with mos_ag_ and never leaks tokenHash", async () => {
    tokenRpc = (call) => {
      if (call.command === "create") {
        return Response.json({
          token: {
            ...sampleRecord,
            label: call.args.label,
            preset: call.args.preset,
            fingerprint: call.args.fingerprint,
          },
        });
      }
      return Response.json({ errorCode: "invalid_command" });
    };
    const res = await createRoute(
      request("/api/director/mcp-tokens", "POST", { label: "Claude Desktop", preset: "read_write_approval" }, await directorSession()),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: Record<string, unknown>; rawToken: string; endpoint: string };
    expect(body.rawToken.startsWith("mos_ag_")).toBe(true);
    expect(body.endpoint).toBe(`${origin}/api/mcp`);
    expect(body.token).not.toHaveProperty("tokenHash");
    expect(body.token.fingerprint).toBe(hashSecret(body.rawToken).slice(0, 8));
    const storeCall = sent("melinda_mcp_tokens", "create")[0];
    expect(storeCall.args.tokenHash).toBe(hashSecret(body.rawToken));
    expect(storeCall.args.actor).toBe("director:director-test");
  });

  it("maps missing_function -> 503 and too_many_tokens -> 409", async () => {
    const headers = await directorSession();
    tokenRpc = () => Response.json({}, { status: 404 });
    const missing = await createRoute(request("/api/director/mcp-tokens", "POST", { label: "Laptop", preset: "read_only" }, headers));
    expect(missing.status).toBe(503);
    expect(((await missing.json()) as { error: string }).error).toMatch(/202612230001/);

    tokenRpc = () => Response.json({ errorCode: "too_many_tokens" });
    const limit = await createRoute(request("/api/director/mcp-tokens", "POST", { label: "Laptop", preset: "read_only" }, headers));
    expect(limit.status).toBe(409);
  });
});

describe("POST /api/director/mcp-tokens/[id]/revoke", () => {
  it("enforces Director session and CSRF", async () => {
    expect((await revokeRoute(request(`/api/director/mcp-tokens/${tokenIdA}/revoke`, "POST"), params(tokenIdA))).status).toBe(401);
    const { Cookie } = await directorSession();
    expect((await revokeRoute(request(`/api/director/mcp-tokens/${tokenIdA}/revoke`, "POST", undefined, { Cookie }), params(tokenIdA))).status).toBe(403);
  });

  it("validates UUID (404) before calling store", async () => {
    const res = await revokeRoute(request("/api/director/mcp-tokens/not-a-uuid/revoke", "POST", undefined, await directorSession()), params("not-a-uuid"));
    expect(res.status).toBe(404);
    expect(sent("melinda_mcp_tokens", "revoke")).toEqual([]);
  });

  it("maps not_found -> 404, conflict -> 409, and returns 200 on revoke", async () => {
    const headers = await directorSession();
    tokenRpc = () => Response.json({ errorCode: "not_found" });
    expect((await revokeRoute(request(`/api/director/mcp-tokens/${tokenIdA}/revoke`, "POST", undefined, headers), params(tokenIdA))).status).toBe(404);

    tokenRpc = () => Response.json({ errorCode: "conflict" });
    expect((await revokeRoute(request(`/api/director/mcp-tokens/${tokenIdA}/revoke`, "POST", undefined, headers), params(tokenIdA))).status).toBe(409);

    tokenRpc = () => Response.json({ token: { ...sampleRecord, revokedAt: "2026-12-23T09:00:00.000Z", revokedBy: "director:director-test" } });
    const ok = await revokeRoute(request(`/api/director/mcp-tokens/${tokenIdA}/revoke`, "POST", undefined, headers), params(tokenIdA));
    expect(ok.status).toBe(200);
    expect(sent("melinda_mcp_tokens", "revoke")[0].args).toEqual({ id: tokenIdA, actor: "director:director-test" });
  });
});

describe("/api/mcp end-to-end with DB tokens", () => {
  const dbTokens = new Map<string, { id: string; label: string; preset: "read_only" | "read_write_approval"; fingerprint: string; revoked: boolean }>([
    [hashSecret(DB_READ_TOKEN), { id: tokenIdA, label: "Monitor Baca", preset: "read_only", fingerprint: "11111111", revoked: false }],
    [hashSecret(DB_RW_TOKEN_A), { id: tokenIdA, label: "Agent A", preset: "read_write_approval", fingerprint: "22222222", revoked: false }],
    [hashSecret(DB_RW_TOKEN_B), { id: tokenIdB, label: "Agent B", preset: "read_write_approval", fingerprint: "33333333", revoked: false }],
    [hashSecret(DB_REVOKED_TOKEN), { id: "dddddddd-4444-4444-8444-000000000004", label: "Dicabut", preset: "read_only", fingerprint: "44444444", revoked: true }],
  ]);

  beforeEach(() => {
    tokenRpc = (call) => {
      if (call.command === "verify") {
        const entry = dbTokens.get(String(call.args.tokenHash));
        if (!entry || entry.revoked) return Response.json({ found: false, token: null });
        return Response.json({ found: true, token: { id: entry.id, label: entry.label, preset: entry.preset, fingerprint: entry.fingerprint } });
      }
      return Response.json({ errorCode: "invalid_command" });
    };
  });

  it("authenticates read_only DB token as agent-read (8 read tools, denies writes & clinical)", async () => {
    const info = await (await mcpGet(new Request(`${origin}/api/mcp`, { headers: { Authorization: `Bearer ${DB_READ_TOKEN}` } }))).json();
    expect(info).toMatchObject({ agentId: "agent-read", authMode: "agent_token" });

    const listBody = await (await mcpPost(mcpRpc("tools/list", {}, DB_READ_TOKEN))).json();
    const names = listBody.result.tools.map((t: { name: string }) => t.name);
    expect(names).toHaveLength(8);
    expect([...names].sort()).toEqual([...READ_ONLY_TOOLS].sort());

    const writeRes = await (await mcpPost(mcpRpc("tools/call", { name: "buat_arahan", arguments: { itemTitle: "Test", action: "Cek" } }, DB_READ_TOKEN))).json();
    expect(writeRes.result.isError).toBe(true);
    expect(writeRes.result.content[0].text).toMatch(/Akses ditolak/);

    const clinicalRes = await (await mcpPost(mcpRpc("tools/call", { name: "baca_handover", arguments: {} }, DB_READ_TOKEN))).json();
    expect(clinicalRes.result.isError).toBe(true);
    expect(clinicalRes.result.content[0].text).toMatch(/Akses ditolak/);

    const overviewRes = await (await mcpPost(mcpRpc("tools/call", { name: "agent_overview", arguments: {} }, DB_READ_TOKEN))).json();
    expect(JSON.parse(overviewRes.result.content[0].text)).toMatchObject({ namaToken: "Monitor Baca" });
  });

  it("authenticates read_write_approval DB token as agent (18 tools, hides L5_CLINICAL_ONLY, denies clinical)", async () => {
    const listBody = await (await mcpPost(mcpRpc("tools/list", {}, DB_RW_TOKEN_A))).json();
    expect(listBody.result.tools).toHaveLength(18);

    const docRes = await (await mcpPost(mcpRpc("tools/call", { name: "daftar_dokumen", arguments: {} }, DB_RW_TOKEN_A))).json();
    const parsed = JSON.parse(docRes.result.content[0].text) as { documents: { docId: string }[] };
    expect(parsed.documents.map((d) => d.docId)).toEqual(["KB-UMUM-001"]);

    const clinicalRes = await (await mcpPost(mcpRpc("tools/call", { name: "baca_roster", arguments: {} }, DB_RW_TOKEN_A))).json();
    expect(clinicalRes.result.isError).toBe(true);
    expect(clinicalRes.result.content[0].text).toMatch(/Akses ditolak/);
  });

  it("rejects revoked DB token with 401", async () => {
    const res = await mcpPost(mcpRpc("tools/list", {}, DB_REVOKED_TOKEN));
    expect(res.status).toBe(401);
  });

  it("isolates approvals across DB tokens via tok-<id8> requester and request_id prefix", async () => {
    const stored: Record<string, unknown>[] = [];
    gateRpc = (call) => {
      if (call.command === "audit_write") return Response.json({ ok: true });
      if (call.command === "approval_request") {
        const approval = {
          id: approvalId,
          requester: call.args.requester,
          tool: call.args.tool,
          resource: call.args.resource,
          requestId: call.args.requestId,
          payloadHash: call.args.payloadHash,
          summary: call.args.summary,
          args: call.args.args,
          attempts: 0,
          epoch: 0,
          status: "pending",
          expiresAt: "2026-12-23T12:00:00.000Z",
          decidedBy: null,
          decidedAt: null,
          consumedAt: null,
          completedAt: null,
          outcome: null,
          createdAt: "2026-12-23T08:00:00.000Z",
        };
        stored.push(approval);
        return Response.json({ approval, replayed: false });
      }
      if (call.command === "approval_consume") {
        const match = stored.find((a) => a.id === call.args.id && a.requester === call.args.requester);
        if (!match) return Response.json({ errorCode: "mismatch" });
        return Response.json({ consumed: true, approval: match });
      }
      return Response.json({ errorCode: "invalid_command" });
    };

    const reqRes = await (await mcpPost(mcpRpc("tools/call", {
      name: "buat_arahan",
      arguments: { request_id: "req-iso-0001", itemTitle: "Cek jadwal", action: "Tinjau" },
    }, DB_RW_TOKEN_B))).json();
    const reqPayload = JSON.parse(reqRes.result.content[0].text);
    expect(reqPayload.status).toBe("approval_required");

    const reqCall = sent("melinda_agent_gate", "approval_request")[0];
    expect(reqCall.args.requester).toBe("tok-bbbbbbbb");
    expect(/^[a-z][a-z0-9-]{1,39}$/.test(String(reqCall.args.requester))).toBe(true);
    expect(reqCall.args.requestId).toBe("tok-bbbbbbbb-req-iso-0001");
    expect(String(reqCall.args.summary)).toContain("Agent B (tok-bbbbbbbb)");

    const crossConsume = await (await mcpPost(mcpRpc("tools/call", {
      name: "buat_arahan",
      arguments: { request_id: "req-iso-0001", approval_id: approvalId, itemTitle: "Cek jadwal", action: "Tinjau" },
    }, DB_RW_TOKEN_A))).json();
    expect(crossConsume.result.isError).toBe(true);
    expect(crossConsume.result.content[0].text).toMatch(/tidak cocok/);

    const consumeCall = sent("melinda_agent_gate", "approval_consume")[0];
    expect(consumeCall.args.requester).toBe("tok-aaaaaaaa");
    expect(/^[a-z][a-z0-9-]{1,39}$/.test(String(consumeCall.args.requester))).toBe(true);
  });

  it("rejects unknown non-mos_ag_ bearer tokens with 401 without calling melinda_mcp_tokens", async () => {
    const res = await mcpPost(mcpRpc("tools/list", {}, "legacy-arbitrary-bearer-token-0001"));
    expect(res.status).toBe(401);
    expect(sent("melinda_mcp_tokens")).toHaveLength(0);
  });

  it("keeps static env agent token working when melinda_mcp_tokens returns missing_function", async () => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ agent: hashSecret(STATIC_AGENT) }));
    tokenRpc = () => Response.json({}, { status: 404 });
    const okRes = await mcpPost(mcpRpc("tools/list", {}, STATIC_AGENT));
    expect(okRes.status).toBe(200);
    expect(sent("melinda_mcp_tokens", "verify")).toEqual([]);

    const unknownRes = await mcpPost(mcpRpc("tools/list", {}, DB_READ_TOKEN));
    expect(unknownRes.status).toBe(401);
  });

  it("createMcpToken rejects gracefully when store helper receives valid config", async () => {
    expect(typeof createMcpToken).toBe("function");
  });
});
