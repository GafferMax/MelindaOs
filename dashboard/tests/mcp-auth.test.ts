import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashSecret } from "@/lib/director/director-auth";
import { DirectorApiError } from "@/lib/director/director-api";
import { authenticateMcp, credentialOf } from "@/lib/mcp/auth";

const KATT = "katt-token-for-test-only-0001";
const OPENBOT = "openbot-token-for-test-only-0002";
const SHARED = "shared-token-for-test-only-0003";
const AGENT = "agent-token-for-test-only-0004";
const AGENT_2 = "agent-token-for-test-only-0005";
const CONFIG_INVALID = "Konfigurasi kredensial agent MCP tidak valid.";

function request(token?: string): Request {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return new Request("https://melindaos.app/api/mcp", { method: "POST", headers });
}

async function rejection(promise: Promise<unknown>): Promise<DirectorApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DirectorApiError) return error;
    throw error;
  }
  throw new Error("expected authenticateMcp to reject");
}

describe("authenticateMcp agent tokens", () => {
  beforeEach(() => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("MELINDAOS_MCP_TOKEN", "");
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASH", "");
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", "");
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("authenticates configured agent tokens and supports rotation", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ katt: [hashSecret(AGENT), hashSecret(AGENT_2)], evelyn: hashSecret(OPENBOT) }));
    expect(await authenticateMcp(request(AGENT))).toMatchObject({ agentId: "katt", mode: "agent_token", credential: "katt" });
    expect(await authenticateMcp(request(AGENT_2))).toMatchObject({ agentId: "katt", mode: "agent_token", credential: "katt" });
    expect(await authenticateMcp(request(OPENBOT))).toMatchObject({ agentId: "evelyn", mode: "agent_token", credential: "evelyn" });
  });

  it("defaults credentialOf to agentId when credential is omitted", () => {
    expect(credentialOf({ agentId: "evelyn", mode: "agent_token", config: null })).toBe("evelyn");
    expect(credentialOf({ agentId: "claude-duet", mode: "agent_token", credential: "claude-oauth", config: null })).toBe("claude-oauth");
  });

  it("rejects an unknown token with 401 and logs only a short fingerprint, never the token", async () => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ katt: hashSecret(AGENT) }));
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = await rejection(authenticateMcp(request("stale-token-from-an-old-rotation")));
    expect(error.status).toBe(401);
    expect(error.message).toBe("Token MCP tidak valid.");
    const logged = info.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain(`"fingerprint":"${hashSecret("stale-token-from-an-old-rotation").slice(0, 8)}"`);
    expect(logged).toContain('"reason":"mismatch"');
    expect(logged).not.toContain("stale-token-from-an-old-rotation");
  });

  it("logs the reason when the bearer is empty", async () => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ katt: hashSecret(AGENT) }));
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = await rejection(authenticateMcp(request("")));
    expect(error.status).toBe(401);
    expect(error.message).toBe("Token MCP kosong.");
    expect(info.mock.calls.map((call) => String(call[0])).join("\n")).toContain('"reason":"empty"');
  });

  it.each([
    ["broken JSON", "{katt:"],
    ["an unknown agent id", JSON.stringify({ "director-legacy": hashSecret(AGENT) })],
    ["a malformed hash", JSON.stringify({ katt: "abc123" })],
    ["duplicate hashes", JSON.stringify({ katt: hashSecret(AGENT), evelyn: hashSecret(AGENT) })],
  ])("fails closed with 503 when MELINDAOS_MCP_AGENT_TOKENS holds %s", async (_label, value) => {
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", value);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = await rejection(authenticateMcp(request(AGENT)));
    expect(error.status).toBe(503);
    expect(error.message).toBe(CONFIG_INVALID);
  });

  it("ignores retired legacy env vars (including malformed MELINDAOS_MCP_TOKEN_HASHES): rejects old tokens with 401 and keeps valid agent tokens working", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("MELINDAOS_MCP_TOKEN", SHARED);
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASH", hashSecret(SHARED));
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", "bad-entry");
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ katt: hashSecret(AGENT) }));

    expect(await authenticateMcp(request(AGENT))).toMatchObject({ agentId: "katt", mode: "agent_token", credential: "katt" });

    for (const oldToken of [SHARED, KATT, OPENBOT]) {
      const error = await rejection(authenticateMcp(request(oldToken)));
      expect(error.status).toBe(401);
      expect(error.message).toBe("Token MCP tidak valid.");
    }
  });

  it("ignores legacy env vars even when they share a hash with MELINDAOS_MCP_AGENT_TOKENS", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASH", hashSecret(AGENT));
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", `openbot=${hashSecret(AGENT)}`);
    vi.stubEnv("MELINDAOS_MCP_AGENT_TOKENS", JSON.stringify({ katt: hashSecret(AGENT) }));
    expect(await authenticateMcp(request(AGENT))).toMatchObject({ agentId: "katt", mode: "agent_token", credential: "katt" });
  });

  it("still requires a token in protected mode when nothing is configured", async () => {
    const error = await rejection(authenticateMcp(request(KATT)));
    expect(error.status).toBe(401);
    expect(error.message).toBe("Token MCP belum dikonfigurasi di server.");
  });

  it("treats legacy-only env vars as unconfigured in protected mode", async () => {
    vi.stubEnv("MELINDAOS_MCP_TOKEN", SHARED);
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASH", hashSecret(SHARED));
    vi.stubEnv("MELINDAOS_MCP_TOKEN_HASHES", `katt=${hashSecret(KATT)}`);
    const error = await rejection(authenticateMcp(request(SHARED)));
    expect(error.status).toBe(401);
    expect(error.message).toBe("Token MCP belum dikonfigurasi di server.");
  });

  it("names the credential 'local' in file mode", async () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("MELINDAOS_DIRECTOR_STORE", undefined);
    expect(await authenticateMcp(request())).toMatchObject({ mode: "file", credential: "local" });
  });
});
