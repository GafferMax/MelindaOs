import { scryptSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as listRoute } from "@/app/api/director/agent-approvals/route";
import { POST as decideRoute } from "@/app/api/director/agent-approvals/[id]/route";
import { POST as login } from "@/app/api/director/session/route";

const origin = "https://synthetic.example";
const salt = "00112233445566778899aabbccddeeff";
const passcodeHash = `scrypt$${salt}$${scryptSync("synthetic-test-passcode", salt, 64).toString("hex")}`;
const id = "00000000-0000-4000-8000-0000000000a1";
const row = { id, requester: "evelyn", tool: "ubah_status_tugas", resource: "task:T-1", requestId: "evelyn-req-0001", payloadHash: "a".repeat(64), summary: "evelyn: ubah_status_tugas task:T-1", epoch: 2, status: "pending", expiresAt: "2026-11-29T08:00:00.000Z", decidedBy: null, decidedAt: null, consumedAt: null, completedAt: null, outcome: null, createdAt: "2026-11-28T08:00:00.000Z" };

type Call = { command: string; args: Record<string, unknown> };
let calls: Call[];
let urls: string[];
let session: { reviewerId: string } | null;
let gate: (call: Call) => Response;

beforeEach(() => {
  calls = []; urls = []; session = null;
  gate = () => Response.json({ errorCode: "invalid_command" });
  vi.stubEnv("MELINDAOS_DIRECTOR_STORE", "supabase");
  vi.stubEnv("MELINDAOS_APP_ORIGIN", origin);
  vi.stubEnv("MELINDAOS_SUPABASE_URL", "https://synthetic.supabase.co");
  vi.stubEnv("MELINDAOS_SUPABASE_SECRET_KEY", "sb_secret_synthetic");
  vi.stubEnv("MELINDAOS_REVIEWER_PASSCODE_HASH", passcodeHash);
  vi.stubEnv("MELINDAOS_REVIEWER_ID", "director-test");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call = JSON.parse(init.body as string) as Call;
    calls.push(call); urls.push(String(url));
    if (call.command === "rate_limit") return Response.json({ allowed: true });
    if (call.command === "rate_reset") return Response.json({ ok: true });
    if (call.command === "session_create") { session = { reviewerId: "director-test" }; return Response.json({ ok: true }); }
    if (call.command === "session_read") return Response.json({ session });
    return gate(call);
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const sent = (command: string) => calls.filter((call) => call.command === command);
function request(path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${origin}${path}`, { method, headers: { "Content-Type": "application/json", Origin: origin, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function humanSession() {
  const response = await login(request("/api/director/session", "POST", { passcode: "synthetic-test-passcode" }));
  expect(response.status).toBe(200);
  const body = await response.json() as { csrfToken: string };
  return { Cookie: response.headers.get("set-cookie")!.split(";")[0], "X-CSRF-Token": body.csrfToken };
}
const params = (value: string) => ({ params: Promise.resolve({ id: value }) });
const decide = async (body: unknown, headers?: Record<string, string>, target = id) =>
  decideRoute(request(`/api/director/agent-approvals/${target}`, "POST", body, headers ?? await humanSession()), params(target));

describe("agent approval review", () => {
  it("refuses callers without a Director session, including an agent bearer token", async () => {
    expect((await listRoute(request("/api/director/agent-approvals", "GET"))).status).toBe(401);
    expect((await decide({ decision: "approved" }, { Authorization: "Bearer synthetic-agent-token" })).status).toBe(401);
    expect(sent("approval_decide")).toEqual([]);
  });

  it("lists pending approvals from melinda_agent_gate without the payload hash", async () => {
    gate = (call) => call.command === "approval_list" ? Response.json({ approvals: [row] }) : Response.json({ errorCode: "invalid_command" });
    const response = await listRoute(request("/api/director/agent-approvals", "GET", undefined, await humanSession()));
    expect(response.status).toBe(200);
    const body = await response.json() as { approvals: Record<string, unknown>[] };
    expect(body.approvals[0]).toMatchObject({ id, tool: "ubah_status_tugas", resource: "task:T-1", status: "pending" });
    expect(body.approvals[0]).not.toHaveProperty("payloadHash");
    // The panel needs the epoch to mark a request asked again after an unknown outcome.
    expect(body.approvals[0]).toMatchObject({ epoch: 2 });
    expect(sent("approval_list")[0].args).toEqual({ status: "pending", limit: 50 });
    expect(urls[calls.findIndex((call) => call.command === "approval_list")]).toMatch(/\/rpc\/melinda_agent_gate$/);
  });

  it("rejects an unknown status before calling the store", async () => {
    expect((await listRoute(request("/api/director/agent-approvals?status=bogus", "GET", undefined, await humanSession()))).status).toBe(400);
    expect(sent("approval_list")).toEqual([]);
  });

  it("needs the CSRF token to decide", async () => {
    const { Cookie } = await humanSession();
    expect((await decide({ decision: "approved" }, { Cookie })).status).toBe(403);
    expect(sent("approval_decide")).toEqual([]);
  });

  it("records the Director as approver, never the requesting agent", async () => {
    gate = (call) => call.command === "approval_decide" ? Response.json({ approval: { ...row, status: "approved", decidedBy: "director:director-test" } }) : Response.json({ errorCode: "invalid_command" });
    const response = await decide({ decision: "approved" });
    expect(response.status).toBe(200);
    expect(sent("approval_decide")).toEqual([{ command: "approval_decide", args: { id, approver: "director:director-test", decision: "approved" } }]);
  });

  it.each([
    ["conflict", 409, /sudah diputuskan/],
    ["expired", 409, /kedaluwarsa/],
    ["self_approval", 403, /sendiri/],
    ["not_found", 404, /tidak ditemukan/],
  ])("maps the store answer %s to %i", async (code, status, text) => {
    gate = () => Response.json({ errorCode: code });
    const response = await decide({ decision: "approved" });
    expect(response.status).toBe(status);
    expect((await response.json() as { error: string }).error).toMatch(text);
  });

  it.each([
    ["an unknown decision", { decision: "maybe" }, id],
    ["an extra field", { decision: "approved", approver: "evelyn" }, id],
    ["a malformed id", { decision: "approved" }, "not-a-uuid"],
  ])("refuses %s before calling the store", async (_label, body, target) => {
    expect((await decide(body, undefined, target)).status).toBeGreaterThanOrEqual(400);
    expect(sent("approval_decide")).toEqual([]);
  });
});
