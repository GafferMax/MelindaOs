import { scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/director/session/route";
import { GET, POST } from "@/app/api/mcp/route";
import { hashSecret } from "@/lib/director/director-auth";
import { authenticateMcp } from "@/lib/mcp/auth";
import { agentMayUse, canonicalTool, CLINICAL_TOOLS, EXTERNAL_AGENT_IDS, MCP_CANONICAL_TOOLS, agentProfile, McpAgentConfigError, parseAgentTokenHashes, type McpToolName } from "@/lib/mcp/agents";
import { CONSEQUENTIAL_TOOLS } from "@/lib/mcp/gate";
import { MCP_TOOLS } from "@/lib/mcp/tools";

const AGENT_TOKEN = "synthetic-agent-token-1";
const ROTATED_AGENT = "synthetic-agent-token-2";
const LEGACY = "synthetic-shared-legacy-token";
const WRITE_TOOLS = ["simpan_jadwal", "ubah_status_tugas", "buat_arahan", "terbitkan_morning_brief", "terbitkan_warta", "sinkronkan_halaman"];
const READ_ONLY_OAUTH_TOOLS = ["agent_overview", "daftar_dokumen", "cari_dokumen", "baca_dokumen", "baca_task_vault", "baca_morning_brief", "baca_warta", "baca_medify"];

function agentTokensEnv() {
  return JSON.stringify({
    agent: [hashSecret(AGENT_TOKEN), hashSecret(ROTATED_AGENT)],
  });
}

function rpc(method: string, params: unknown, token?: string) {
  return new Request("https://synthetic.example/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function listTools(token: string): Promise<string[]> {
  const body = await (await POST(rpc("tools/list", {}, token))).json();
  return body.result.tools.map((tool: { name: string }) => tool.name);
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const body = await (await POST(rpc("tools/call", { name, arguments: args }, token))).json();
  return { isError: body.result.isError as boolean, text: body.result.content[0].text as string };
}

describe("agent permission profiles", () => {
  it("never give an external agent a clinical tool", () => {
    expect(EXTERNAL_AGENT_IDS).toEqual(["agent"]);
    for (const agent of EXTERNAL_AGENT_IDS) for (const tool of CLINICAL_TOOLS) expect(agentMayUse(agent, tool), `${agent} ${tool}`).toBe(false);
  });

  it("know none of the removed ids", () => {
    const removed = [
      "evelyn",
      "alice",
      "katt",
      "claude-duet",
      "company-docs",
      "director-legacy",
      "retired-agent",
      "grok-ops",
      "atlasdot",
      "mel-exec-ops",
      "mel-finance-ops",
      "mel-hospital-ops",
      "mel-quality-ops",
      "mel-medical-ops",
      "mel-legal-ops",
      "mel-people-ops",
      "mel-claims-ops",
      "mel-service-ops",
      "mel-media-ops",
    ];
    for (const id of removed) {
      expect(agentProfile(id), id).toBeNull();
      expect(EXTERNAL_AGENT_IDS as readonly string[], id).not.toContain(id);
      expect(agentMayUse(id, "agent_overview"), id).toBe(false);
      expect(() => parseAgentTokenHashes(JSON.stringify({ [id]: "a".repeat(64) })), id).toThrow(McpAgentConfigError);
    }
  });

  it("keep claude-oauth read-only and refuse it in MELINDAOS_MCP_AGENT_TOKENS", () => {
    const oauth = agentProfile("claude-oauth");
    expect(oauth).not.toBeNull();
    expect(EXTERNAL_AGENT_IDS as readonly string[]).not.toContain("claude-oauth");
    expect([...(oauth?.tools ?? [])].sort()).toEqual([...READ_ONLY_OAUTH_TOOLS].sort());
    expect(oauth?.tools.size).toBe(8);
    for (const tool of [...CLINICAL_TOOLS, ...WRITE_TOOLS, "usulkan_edit_dokumen"]) {
      expect(agentMayUse("claude-oauth", tool), tool).toBe(false);
    }
    expect(() => parseAgentTokenHashes(JSON.stringify({ "claude-oauth": "a".repeat(64) }))).toThrow(McpAgentConfigError);
  });

  it("give agent every tool except the clinical ones, with each write behind an approval", () => {
    const agent = agentProfile("agent");
    expect(EXTERNAL_AGENT_IDS).toContain("agent");
    expect([...(agent?.tools ?? [])].sort()).toEqual(MCP_CANONICAL_TOOLS.filter((tool) => !CLINICAL_TOOLS.includes(tool)).sort());
    expect(agent?.tools.size).toBe(18);
    for (const tool of [...WRITE_TOOLS, "usulkan_edit_dokumen"] as McpToolName[]) {
      expect(agentMayUse("agent", tool), tool).toBe(true);
      expect(CONSEQUENTIAL_TOOLS.has(tool), tool).toBe(true);
    }
  });

  it("reject legacy aliases and deny unknown names and agents", () => {
    const removedAliases = ["knowledge_list", "knowledge_search", "knowledge_get", "schedule_get", "schedule_replace"];
    for (const alias of removedAliases) {
      expect(canonicalTool(alias), alias).toBeNull();
      expect(agentMayUse("agent", alias), alias).toBe(false);
      expect(agentMayUse("claude-oauth", alias), alias).toBe(false);
    }
    expect(agentMayUse("agent", "hapus_semua")).toBe(false);
    expect(agentMayUse("ALL_ACCESS", "agent_overview")).toBe(false);
  });

  it("list every defined tool and only defined tools as canonical", () => {
    expect([...MCP_CANONICAL_TOOLS].sort()).toEqual(MCP_TOOLS.map((tool) => tool.name).sort());
  });
});

describe("agent token map", () => {
  it("accept a valid hash or two-hash rotation for agent and refuse a malformed one", () => {
    expect([...parseAgentTokenHashes(JSON.stringify({ agent: "a".repeat(64) }))]).toEqual([["a".repeat(64), "agent"]]);
    expect([...parseAgentTokenHashes(JSON.stringify({ agent: ["a".repeat(64), "b".repeat(64)] }))]).toEqual([
      ["a".repeat(64), "agent"],
      ["b".repeat(64), "agent"],
    ]);
    expect(() => parseAgentTokenHashes('{"agent":"bukan-hex"}')).toThrow(McpAgentConfigError);
  });

  it.each([
    ["broken JSON", "{agent:"],
    ["an array", "[]"],
    ["an unknown agent", JSON.stringify({ alfred: "a".repeat(64) })],
    ["a hash that is not SHA-256 hex", JSON.stringify({ agent: "not-a-hash" })],
    ["three hashes", JSON.stringify({ agent: ["a".repeat(64), "b".repeat(64), "c".repeat(64)] })],
    ["duplicate hash in rotation", JSON.stringify({ agent: ["a".repeat(64), "a".repeat(64)] })],
  ])("refuses %s", (_label, raw) => {
    expect(() => parseAgentTokenHashes(raw)).toThrow();
  });

  it("reads an empty value as no agent tokens", () => {
    expect(parseAgentTokenHashes(undefined).size).toBe(0);
    expect(parseAgentTokenHashes("  ").size).toBe(0);
  });
});

describe("/api/mcp with agent tokens", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("MELINDAOS_DIRECTOR_STORE", "supabase");
    vi.stubEnv("MELINDAOS_MCP_TOKEN", LEGACY);
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", agentTokensEnv());
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("identifies agent by its own token and accepts both hashes during a rotation", async () => {
    const body = await (await GET(new Request("https://synthetic.example/api/mcp", { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } }))).json();
    expect(body).toMatchObject({ agentId: "agent", authMode: "agent_token" });
    const rotated = await (await GET(new Request("https://synthetic.example/api/mcp", { headers: { Authorization: `Bearer ${ROTATED_AGENT}` } }))).json();
    expect(rotated.agentId).toBe("agent");
  });

  it("denies an invalid or unknown credential", async () => {
    expect((await POST(rpc("tools/list", {}, "synthetic-unknown-agent-token"))).status).toBe(401);
    expect((await POST(rpc("tools/list", {}))).status).toBe(401);
  });

  it("fails closed for every token when the agent map is invalid", async () => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ alfred: "a".repeat(64) }));
    expect((await POST(rpc("tools/list", {}, AGENT_TOKEN))).status).toBe(503);
    expect((await POST(rpc("tools/list", {}, LEGACY))).status).toBe(503);
  });

  it("ignores retired legacy shared and per-bot tokens even when malformed", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASH", hashSecret(LEGACY));
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", "bad-entry");
    expect((await POST(rpc("tools/list", {}, LEGACY))).status).toBe(401);
    expect((await POST(rpc("tools/list", {}, AGENT_TOKEN))).status).toBe(200);
  });

  it("lists only the 18 non-clinical tools for agent", async () => {
    const tools = await listTools(AGENT_TOKEN);
    expect(tools).toHaveLength(18);
    for (const tool of [...WRITE_TOOLS, "usulkan_edit_dokumen", "baca_jadwal", "baca_dokumen", "baca_medify"]) expect(tools, tool).toContain(tool);
    for (const tool of CLINICAL_TOOLS) expect(tools, tool).not.toContain(tool);
  });

  it("refuses a token for a removed id and fails closed when one is left in the map", async () => {
    expect((await POST(rpc("tools/list", {}, "synthetic-retired-token-1"))).status).toBe(401);
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ agent: hashSecret(AGENT_TOKEN), evelyn: hashSecret("synthetic-retired-token-1") }));
    expect((await POST(rpc("tools/list", {}, AGENT_TOKEN))).status).toBe(503);
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", agentTokensEnv());
    vi.stubEnv("MELINDAOS_MCP_MEL_FINANCE_OPS_TOKEN_HASH", hashSecret("synthetic-ops-token"));
    expect((await POST(rpc("tools/list", {}, "synthetic-ops-token"))).status).toBe(401);
    expect((await POST(rpc("tools/list", {}, AGENT_TOKEN))).status).toBe(200);
  });

  it("rejects a retired per-bot token with 401 while keeping valid agent tokens working", async () => {
    const BOT = "synthetic-legacy-bot-token-1";
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", `grokbot=${hashSecret(BOT)}`);
    const botRes = await GET(new Request("https://synthetic.example/api/mcp", { headers: { Authorization: `Bearer ${BOT}` } }));
    expect(botRes.status).toBe(401);
    const agentRes = await GET(new Request("https://synthetic.example/api/mcp", { headers: { Authorization: `Bearer ${AGENT_TOKEN}` } }));
    expect(agentRes.status).toBe(200);
  });

  it("refuses a direct call to a clinical tool, a removed alias, or an unknown tool", async () => {
    for (const name of CLINICAL_TOOLS) {
      const result = await callTool(AGENT_TOKEN, name, { date: "2026-11-16", items: [] });
      expect(result.isError, name).toBe(true);
      expect(result.text).toMatch(/Akses ditolak/);
    }
    for (const name of ["knowledge_get", "schedule_replace", "hapus_semua"]) {
      const result = await callTool(AGENT_TOKEN, name, { date: "2026-11-16", items: [] });
      expect(result.isError, name).toBe(true);
      expect(result.text).toMatch(/tidak ditemukan/);
    }
  });

  it("never gives the unprotected local-file identity a store", async () => {
    vi.unstubAllEnvs();
    vi.stubEnv("MELINDAOS_DIRECTOR_STORE", "file");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL", "");
    const ctx = await authenticateMcp(rpc("tools/list", {}));
    expect(ctx).toMatchObject({ agentId: "local-file", mode: "file", config: null });
    vi.stubEnv("MELINDAOS_DIRECTOR_STORE", "supabase");
    await expect(authenticateMcp(rpc("tools/list", {}))).rejects.toMatchObject({ status: 401 });
  });

  it("refuses a Director cookie POST without the same-origin CSRF token", async () => {
    const origin = "https://synthetic.example";
    const salt = "00112233445566778899aabbccddeeff";
    vi.stubEnv("MELINDAOS_APP_ORIGIN", origin);
    vi.stubEnv("MELINDAOS_SUPABASE_URL", "https://synthetic.supabase.co");
    vi.stubEnv("MELINDAOS_SUPABASE_SECRET_KEY", "sb_secret_synthetic");
    vi.stubEnv("MELINDAOS_REVIEWER_ID", "director-mcp");
    vi.stubEnv("MELINDAOS_REVIEWER_PASSCODE_HASH", `scrypt$${salt}$${scryptSync("synthetic-test-passcode", salt, 64).toString("hex")}`);
    let session: { reviewerId: string } | null = null;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { command } = JSON.parse(init.body as string) as { command: string };
      if (command === "session_create") { session = { reviewerId: "director-mcp" }; return Response.json({ ok: true }); }
      if (command === "session_read") return Response.json({ session });
      return Response.json({ allowed: true, ok: true });
    });
    try {
      const loginResponse = await login(new Request(`${origin}/api/director/session`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ passcode: "synthetic-test-passcode" }) }));
      expect(loginResponse.status).toBe(200);
      const { csrfToken } = (await loginResponse.json()) as { csrfToken: string };
      const Cookie = loginResponse.headers.get("set-cookie")!.split(";")[0];
      const call = (headers: Record<string, string>) => POST(new Request(`${origin}/api/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Cookie, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }));
      expect((await call({ Origin: "https://attacker.example" })).status).toBe(403);
      expect((await call({ Origin: origin })).status).toBe(403);
      expect((await call({ Origin: "https://attacker.example", "X-CSRF-Token": csrfToken })).status).toBe(403);
      expect((await call({ Origin: origin, "X-CSRF-Token": csrfToken })).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("counts agent against its own rate-limit bucket", async () => {
    vi.stubEnv("MELINDAOS_APP_ORIGIN", "https://synthetic.example");
    vi.stubEnv("MELINDAOS_SUPABASE_URL", "https://synthetic.supabase.co");
    vi.stubEnv("MELINDAOS_SUPABASE_SECRET_KEY", "sb_secret_synthetic");
    vi.stubEnv("MELINDAOS_REVIEWER_ID", "director-mcp");
    vi.stubEnv("MELINDAOS_REVIEWER_PASSCODE_HASH", `scrypt$00112233445566778899aabbccddeeff$${"ab".repeat(64)}`);
    const buckets: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const { command, args } = JSON.parse((init?.body as string) || "{}") as { command?: string; args?: { bucket?: string } };
      if (command === "rate_limit") buckets.push(String(args?.bucket));
      return Response.json({ allowed: true });
    });
    try {
      await POST(rpc("ping", {}, AGENT_TOKEN));
      expect(buckets).toEqual(["mcp:agent:agent"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
