import { scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as login } from "@/app/api/director/session/route";
import { GET, POST } from "@/app/api/mcp/route";
import { hashSecret } from "@/lib/director/director-auth";
import { authenticateMcp } from "@/lib/mcp/auth";
import { agentMayUse, CLINICAL_TOOLS, EXTERNAL_AGENT_IDS, MCP_CANONICAL_TOOLS, MCP_TOOL_ALIASES, MEDIFY_SECTIONS, agentProfile, McpAgentConfigError, parseAgentTokenHashes, type McpToolName } from "@/lib/mcp/agents";
import { CONSEQUENTIAL_TOOLS } from "@/lib/mcp/gate";
import { MCP_TOOLS } from "@/lib/mcp/tools";

const TOKENS = { katt: "synthetic-katt-token-1", "claude-duet": "synthetic-duet-token-1", alice: "synthetic-alice-token-1", grokbot: "synthetic-grokbot-token-1" } as const;
const ROTATED_KATT = "synthetic-katt-token-2";
const LEGACY = "synthetic-shared-legacy-token";
const WRITE_TOOLS = ["simpan_jadwal", "ubah_status_tugas", "buat_arahan", "terbitkan_morning_brief", "terbitkan_warta", "sinkronkan_halaman"];

function agentTokensEnv() {
  return JSON.stringify({
    katt: [hashSecret(TOKENS.katt), hashSecret(ROTATED_KATT)],
    "claude-duet": hashSecret(TOKENS["claude-duet"]),
    alice: hashSecret(TOKENS.alice),
    grokbot: hashSecret(TOKENS.grokbot),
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
  it("never give an external agent a clinical tool, and give Katt and Claude Duet no write tool", () => {
    for (const agent of EXTERNAL_AGENT_IDS) for (const tool of CLINICAL_TOOLS) expect(agentMayUse(agent, tool), `${agent} ${tool}`).toBe(false);
    for (const tool of WRITE_TOOLS) {
      expect(agentMayUse("katt", tool), tool).toBe(false);
      expect(agentMayUse("claude-duet", tool), tool).toBe(false);
    }
    expect(agentMayUse("katt", "simpan_jadwal")).toBe(false);
  });

  it("give Atlas every non-clinical read, no write, and no static token", () => {
    const reads = MCP_CANONICAL_TOOLS.filter((tool) => !CONSEQUENTIAL_TOOLS.has(tool) && !CLINICAL_TOOLS.includes(tool));
    expect([...agentProfile("atlas")!.tools].sort()).toEqual([...reads].sort());
    expect(agentProfile("atlas")).toMatchObject({ medifySections: MEDIFY_SECTIONS });
    expect(() => parseAgentTokenHashes(JSON.stringify({ atlas: "a".repeat(64) }))).toThrow(McpAgentConfigError);
  });

  it("give Jesse every non-clinical tool, with writes behind an approval, and no static token", () => {
    expect([...agentProfile("jesse")!.tools].sort()).toEqual(MCP_CANONICAL_TOOLS.filter((tool) => !CLINICAL_TOOLS.includes(tool)).sort());
    expect(agentProfile("jesse")).toMatchObject({ medifySections: MEDIFY_SECTIONS });
    expect(() => parseAgentTokenHashes(JSON.stringify({ jesse: "a".repeat(64) }))).toThrow(McpAgentConfigError);
  });

  it("know none of the removed ids", () => {
    const removed = ["retired-agent", "grok-ops", "mel-exec-ops", "mel-finance-ops", "mel-hospital-ops", "mel-quality-ops", "mel-medical-ops", "mel-legal-ops", "mel-people-ops", "mel-claims-ops", "mel-service-ops", "mel-media-ops"];
    for (const id of removed) {
      expect(agentProfile(id), id).toBeNull();
      expect(EXTERNAL_AGENT_IDS as readonly string[], id).not.toContain(id);
      expect(agentMayUse(id, "agent_overview"), id).toBe(false);
      expect(() => parseAgentTokenHashes(JSON.stringify({ [id]: "a".repeat(64) })), id).toThrow(McpAgentConfigError);
    }
  });

  it("give Alice every tool except the clinical ones, with each write behind an approval", () => {
    const alice = agentProfile("alice");
    expect(EXTERNAL_AGENT_IDS).toContain("alice");
    expect([...(alice?.tools ?? [])].sort()).toEqual(MCP_CANONICAL_TOOLS.filter((tool) => !CLINICAL_TOOLS.includes(tool)).sort());
    expect(alice?.tools.size).toBe(18);
    for (const tool of [...WRITE_TOOLS, "usulkan_edit_dokumen"] as McpToolName[]) {
      expect(agentMayUse("alice", tool), tool).toBe(true);
      expect(CONSEQUENTIAL_TOOLS.has(tool), tool).toBe(true);
    }
    expect(alice?.medifySections).toEqual([...MEDIFY_SECTIONS]);
  });

  it("give Grokbot the non-clinical reads without Medify, and only two writes, each behind an approval", () => {
    const grokbot = agentProfile("grokbot");
    expect([...(grokbot?.tools ?? [])].sort()).toEqual([
      "agent_overview", "baca_dokumen", "baca_jadwal", "baca_jadwal_struktural", "baca_morning_brief", "baca_task_vault",
      "baca_tugas", "baca_warta", "buat_arahan", "cari_dokumen", "daftar_dokumen", "ubah_status_tugas",
    ]);
    for (const tool of ["ubah_status_tugas", "buat_arahan"] as McpToolName[]) expect(CONSEQUENTIAL_TOOLS.has(tool), tool).toBe(true);
    expect(grokbot?.medifySections).toEqual([]);
  });

  it("authorise an alias as the tool it stands for and deny unknown names and agents", () => {
    expect(agentMayUse("alice", "schedule_replace")).toBe(true);
    expect(agentMayUse("katt", "schedule_replace")).toBe(false);
    expect(agentMayUse("katt", "knowledge_get")).toBe(false);
    expect(agentMayUse("claude-duet", "knowledge_get")).toBe(true);
    expect(agentMayUse("katt", "hapus_semua")).toBe(false);
    expect(agentMayUse("ALL_ACCESS", "agent_overview")).toBe(false);
    for (const target of Object.values(MCP_TOOL_ALIASES)) expect(MCP_CANONICAL_TOOLS).toContain(target);
  });

  it("give Evelyn and Activepieces nothing", () => {
    for (const id of ["evelyn", "activepieces"]) {
      expect(agentProfile(id), id).toBeNull();
      expect(EXTERNAL_AGENT_IDS as readonly string[], id).not.toContain(id);
      for (const tool of MCP_CANONICAL_TOOLS) expect(agentMayUse(id, tool), `${id} ${tool}`).toBe(false);
    }
  });

  it("list every defined tool and only defined tools as canonical", () => {
    expect([...MCP_CANONICAL_TOOLS].sort()).toEqual(MCP_TOOLS.map((tool) => tool.name).sort());
  });
});

describe("agent token map", () => {
  it("accept a valid hash for Alice and refuse a malformed one", () => {
    expect([...parseAgentTokenHashes(JSON.stringify({ alice: "a".repeat(64) }))]).toEqual([["a".repeat(64), "alice"]]);
    expect(() => parseAgentTokenHashes('{"alice":"bukan-hex"}')).toThrow(McpAgentConfigError);
  });

  it.each([
    ["broken JSON", "{katt:"],
    ["an array", "[]"],
    ["an unknown agent", JSON.stringify({ alfred: "a".repeat(64) })],
    ["a hash that is not SHA-256 hex", JSON.stringify({ katt: "not-a-hash" })],
    ["three hashes", JSON.stringify({ katt: ["a".repeat(64), "b".repeat(64), "c".repeat(64)] })],
    ["one hash for two agents", JSON.stringify({ katt: "a".repeat(64), alice: "a".repeat(64) })],
    ["a removed agent's hash reused by another agent", JSON.stringify({ evelyn: "a".repeat(64), katt: "a".repeat(64) })],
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

  it("names each agent by its own token and accepts both hashes during a rotation", async () => {
    for (const [agent, token] of Object.entries(TOKENS)) {
      const body = await (await GET(new Request("https://synthetic.example/api/mcp", { headers: { Authorization: `Bearer ${token}` } }))).json();
      expect(body).toMatchObject({ agentId: agent, authMode: "agent_token" });
    }
    const rotated = await (await GET(new Request("https://synthetic.example/api/mcp", { headers: { Authorization: `Bearer ${ROTATED_KATT}` } }))).json();
    expect(rotated.agentId).toBe("katt");
  });

  it("denies an invalid or unknown credential", async () => {
    expect((await POST(rpc("tools/list", {}, "synthetic-unknown-agent-token"))).status).toBe(401);
    expect((await POST(rpc("tools/list", {}))).status).toBe(401);
  });

  it("fails closed for every token when the agent map is invalid", async () => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ alfred: "a".repeat(64) }));
    expect((await POST(rpc("tools/list", {}, TOKENS.katt))).status).toBe(503);
    expect((await POST(rpc("tools/list", {}, LEGACY))).status).toBe(503);
  });

  it("fails closed when an agent token equals the old shared token", async () => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ katt: hashSecret(LEGACY) }));
    expect((await POST(rpc("tools/list", {}, LEGACY))).status).toBe(503);
  });

  it("lists only the tools each profile allows", async () => {
    const katt = await listTools(TOKENS.katt);
    expect(katt).toContain("baca_task_vault");
    expect(katt).not.toContain("ubah_status_tugas");
    expect(katt).not.toContain("baca_dokumen");
    const duet = await listTools(TOKENS["claude-duet"]);
    expect(duet).toContain("cari_dokumen");
    for (const tool of [...WRITE_TOOLS, ...CLINICAL_TOOLS]) expect(duet).not.toContain(tool);
    const legacy = await listTools(LEGACY);
    expect(legacy).toContain("buat_arahan");
    for (const tool of CLINICAL_TOOLS) expect(legacy).not.toContain(tool);
    const alice = await listTools(TOKENS.alice);
    expect(alice).toHaveLength(18);
    for (const tool of [...WRITE_TOOLS, "usulkan_edit_dokumen", "baca_jadwal", "baca_dokumen", "baca_medify"]) expect(alice, tool).toContain(tool);
    for (const tool of CLINICAL_TOOLS) expect(alice, tool).not.toContain(tool);
  });

  it("lists Grokbot's twelve tools and refuses a direct call to any other", async () => {
    const listed = await listTools(TOKENS.grokbot);
    expect(listed).toHaveLength(12);
    for (const tool of MCP_CANONICAL_TOOLS.filter((name) => !listed.includes(name))) {
      const result = await callTool(TOKENS.grokbot, tool, { date: "2026-11-16" });
      expect(result.isError, tool).toBe(true);
      expect(result.text, tool).toMatch(/Akses ditolak/);
    }
  });

  it.each([["grokbot", "MELINDAOS_MCP_GROKBOT_TOKEN_HASH", 12], ["melinda", "MELINDAOS_MCP_MELINDA_TOKEN_HASH", 3]] as const)("accepts %s's token from its own setting, next to the agent map", async (agentId, setting, tools) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const own = "synthetic-own-token";
    vi.stubEnv(setting, ` ${hashSecret(own).toUpperCase()} `);
    expect(await authenticateMcp(rpc("ping", {}, own))).toMatchObject({ agentId, mode: "agent_token", credential: agentId });
    expect((await authenticateMcp(rpc("ping", {}, TOKENS.alice))).agentId).toBe("alice");
    // With no other credential configured, the setting still counts as configured.
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", "");
    expect(await listTools(own)).toHaveLength(tools);
  });

  it.each(["MELINDAOS_MCP_GROKBOT_TOKEN_HASH", "MELINDAOS_MCP_MELINDA_TOKEN_HASH"])("skips a malformed or reused %s without touching any other agent", async (setting) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    for (const value of ["synthetic-raw-token-pasted-by-mistake", hashSecret(TOKENS.alice), hashSecret(LEGACY)]) {
      vi.stubEnv(setting, value);
      await expect(authenticateMcp(rpc("ping", {}, "synthetic-raw-token-pasted-by-mistake"))).rejects.toMatchObject({ status: 401 });
      expect((await authenticateMcp(rpc("ping", {}, TOKENS.alice))).agentId).toBe("alice");
      expect((await authenticateMcp(rpc("ping", {}, LEGACY))).agentId).toBe("director-legacy");
    }
  });

  it("keeps Grokbot on a hash that Melinda's setting repeats", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("MELINDAOS_MCP_GROKBOT_TOKEN_HASH", hashSecret("synthetic-own-token"));
    vi.stubEnv("MELINDAOS_MCP_MELINDA_TOKEN_HASH", hashSecret("synthetic-own-token"));
    expect((await authenticateMcp(rpc("ping", {}, "synthetic-own-token"))).agentId).toBe("grokbot");
  });

  it("refuses a token for a removed id and fails closed when one is left in the map", async () => {
    expect((await POST(rpc("tools/list", {}, "synthetic-retired-token-1"))).status).toBe(401);
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ katt: hashSecret(TOKENS.katt), "retired-agent": hashSecret("synthetic-retired-token-1") }));
    expect((await POST(rpc("tools/list", {}, TOKENS.katt))).status).toBe(503);
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", agentTokensEnv());
    vi.stubEnv("MELINDAOS_MCP_MEL_FINANCE_OPS_TOKEN_HASH", hashSecret("synthetic-ops-token"));
    expect((await POST(rpc("tools/list", {}, "synthetic-ops-token"))).status).toBe(401);
    expect((await POST(rpc("tools/list", {}, TOKENS.katt))).status).toBe(200);
  });

  it("refuses Evelyn and Activepieces with a 401 while their hashes are still stored, and keeps every other agent working", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const removed = { evelyn: "synthetic-evelyn-token-1", activepieces: "synthetic-activepieces-token-1" };
    const own = "synthetic-activepieces-own-token";
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ evelyn: hashSecret(removed.evelyn), activepieces: [hashSecret(removed.activepieces)], ...JSON.parse(agentTokensEnv()) }));
    vi.stubEnv("MELINDAOS_MCP_ACTIVEPIECES_TOKEN_HASH", hashSecret(own));
    for (const token of [removed.evelyn, removed.activepieces, own]) {
      expect((await POST(rpc("tools/list", {}, token))).status, token).toBe(401);
      expect((await POST(rpc("tools/call", { name: "agent_overview", arguments: {} }, token))).status, token).toBe(401);
    }
    for (const [agentId, token] of Object.entries(TOKENS)) expect((await authenticateMcp(rpc("ping", {}, token))).agentId).toBe(agentId);
  });

  it("runs a legacy per-bot token as director-legacy: no clinical tool listed or callable", async () => {
    const BOT = "synthetic-legacy-bot-token-1";
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", `grokbot=${hashSecret(BOT)}`);
    const discovery = await (await GET(new Request("https://synthetic.example/api/mcp", { headers: { Authorization: `Bearer ${BOT}` } }))).json();
    expect(discovery).toMatchObject({ agentId: "director-legacy", authMode: "master_token", credential: "grokbot" });
    const tools = await listTools(BOT);
    for (const tool of CLINICAL_TOOLS) expect(tools, tool).not.toContain(tool);
    for (const tool of CLINICAL_TOOLS) {
      const result = await callTool(BOT, tool, { date: "2026-11-16" });
      expect(result.isError, tool).toBe(true);
      expect(result.text).toMatch(/Akses ditolak/);
    }
  });

  it("fails closed when a bot token equals the old raw shared token", async () => {
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", `grokbot=${hashSecret(LEGACY)}`);
    expect((await POST(rpc("tools/list", {}, LEGACY))).status).toBe(503);
    expect((await POST(rpc("tools/list", {}, TOKENS.katt))).status).toBe(503);
  });

  it("refuses a direct call to an unlisted tool, its alias, an unknown tool and a clinical tool", async () => {
    for (const [token, name] of [
      [TOKENS.katt, "ubah_status_tugas"],
      [TOKENS.katt, "knowledge_get"],
      [TOKENS.katt, "buat_arahan"],
      [TOKENS.alice, "baca_roster"],
      [TOKENS["claude-duet"], "schedule_replace"],
      [TOKENS["claude-duet"], "terbitkan_warta"],
      [TOKENS.alice, "baca_handover"],
      [LEGACY, "baca_insiden"],
    ] as const) {
      const result = await callTool(token, name, { date: "2026-11-16", items: [] });
      expect(result.isError, `${token} ${name}`).toBe(true);
      expect(result.text).toMatch(/Akses ditolak/);
    }
    const unknown = await callTool(TOKENS.alice, "hapus_semua");
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/tidak ditemukan/);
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

  it("counts each agent against its own rate-limit bucket", async () => {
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
      await POST(rpc("ping", {}, TOKENS.katt));
      await POST(rpc("ping", {}, TOKENS.alice));
      await POST(rpc("ping", {}, LEGACY));
      expect(buckets).toEqual(["mcp:katt:katt", "mcp:alice:alice", "mcp:director-legacy:shared"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

