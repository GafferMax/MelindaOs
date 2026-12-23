import { describe, expect, it, vi } from "vitest";
import type { KnowledgeDocument } from "@/lib/contracts";
import type { McpAuthContext } from "@/lib/mcp/auth";
import { agentMayUse, MCP_CANONICAL_TOOLS } from "@/lib/mcp/agents";
import { CONSEQUENTIAL_TOOLS } from "@/lib/mcp/gate";
import { executeMcpTool, MCP_TOOLS } from "@/lib/mcp/tools";

const doc = (path: string, docId: string, title: string, authorityLevel?: string): KnowledgeDocument => ({
  path, category: "A", title, docId, domain: "Sintetis", department: "", lastReviewed: "", tags: [],
  searchableText: title.toLowerCase(), ...(authorityLevel ? { authorityLevel } : {}),
});
const OPS = doc("knowledge/01_HOSPITAL/sintetis/operasional.md", "OPS-1", "Operasional umum");
const L5 = doc("knowledge/06_CLINICAL/pedoman/rahasia.md", "L5-1", "Pedoman rahasia", "L5_CLINICAL_ONLY");

vi.mock("@/lib/repository", async (original) => ({
  ...(await original<typeof import("@/lib/repository")>()),
  loadKnowledgeDocuments: async () => [OPS, L5],
}));

/** Records what reaches the approval store, enough to see what the Director would review. */
function store() {
  const requests: Record<string, unknown>[] = [];
  const config = {
    store: {
      call: async (command: string, args: Record<string, unknown>) => {
        if (command === "audit_write") return { audit: { id: 1 } };
        if (command === "approval_request") {
          requests.push(args);
          return { approval: { id: "00000000-0000-4000-8000-000000000001", status: "pending", expiresAt: "2099-01-01T00:00:00Z", epoch: 0 }, replayed: false };
        }
        throw new Error(`unexpected ${command}`);
      },
    },
  } as unknown as McpAuthContext["config"];
  return { config, requests };
}

const token = (config: McpAuthContext["config"]): McpAuthContext => ({ agentId: "agent", mode: "agent_token", credential: "agent", config });
const proposal = { path: OPS.path, bagian: "Jam layanan", teks_usulan: "Layanan buka pukul 07.00 sampai 21.00 WIB.", alasan: "Jam layanan berubah sejak Desember.", request_id: "docs-edit-0001" };

describe("agent document proposals", () => {
  it("allows agent to search, read and propose, and keeps claude-oauth read-only", () => {
    for (const tool of ["agent_overview", "daftar_dokumen", "cari_dokumen", "baca_dokumen", "usulkan_edit_dokumen"] as const) {
      expect(agentMayUse("agent", tool)).toBe(true);
    }
    expect(MCP_CANONICAL_TOOLS.filter((tool) => agentMayUse("agent", tool))).toHaveLength(18);
    expect(agentMayUse("claude-oauth", "usulkan_edit_dokumen")).toBe(false);
  });

  it("lists the proposal tool as a write that needs a Director approval", () => {
    expect(MCP_TOOLS.map((tool) => tool.name)).toContain("usulkan_edit_dokumen");
    expect(CONSEQUENTIAL_TOOLS.has("usulkan_edit_dokumen")).toBe(true);
    expect(agentMayUse("claude-oauth", "usulkan_edit_dokumen")).toBe(false);
  });
});

describe("usulkan_edit_dokumen", () => {
  it("queues the full proposal for the Director and changes nothing", async () => {
    const { config, requests } = store();
    const result = await executeMcpTool("usulkan_edit_dokumen", proposal, token(config));
    expect(result).toMatchObject({ status: "approval_required" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ requester: "agent", tool: "usulkan_edit_dokumen", resource: `dokumen:${OPS.path}`, args: { teks_usulan: proposal.teks_usulan, bagian: "Jam layanan" } });
    expect(String(requests[0].summary)).toContain("Jam layanan berubah");
  });

  it("answers for a clinical-only document exactly as for a missing one, and queues nothing", async () => {
    const { config, requests } = store();
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...proposal, path: L5.path }, token(config))).rejects.toThrow(/tidak ditemukan/);
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...proposal, path: "L5-1" }, token(config))).rejects.toThrow(/tidak ditemukan/);
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...proposal, path: "06_CLINICAL/pedoman/rahasia.md" }, token(config))).rejects.toThrow(/tidak ditemukan/);
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...proposal, path: "knowledge/tidak-ada.md" }, token(config))).rejects.toThrow(/tidak ditemukan/);
    expect(requests).toHaveLength(0);
  });

  it("binds the approval to the document's own path when the agent names it by doc_id", async () => {
    const { config, requests } = store();
    await executeMcpTool("usulkan_edit_dokumen", { ...proposal, path: "ops-1" }, token(config));
    expect(requests[0]).toMatchObject({ resource: `dokumen:${OPS.path}` });
  });

  it.each([
    ["no reason", { alasan: "" }, /alasan/],
    ["empty text", { teks_usulan: "  " }, /teks_usulan/],
    ["text over 20 000 characters", { teks_usulan: "a".repeat(20_001) }, /teks_usulan/],
    ["a patient identifier", { teks_usulan: "Ny. Sintetis RM 123456 dirawat." }, /pasien|identitas|PHI/i],
    ["a patient identifier split by zero-width spaces", { teks_usulan: "Ny\u200B. Sinta RM 1\u200B23456 dirawat." }, /pasien|identitas|PHI/i],
  ])("refuses %s before any approval", async (_label, change, message) => {
    const { config, requests } = store();
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...proposal, ...change }, token(config))).rejects.toThrow(message);
    expect(requests).toHaveLength(0);
  });

  it("refuses a property outside the schema, so nothing rides along under another name", async () => {
    const { config, requests } = store();
    await expect(executeMcpTool("usulkan_edit_dokumen", { ...proposal, "Ny. Sintetis RM 123456": "x" }, token(config))).rejects.toThrow(/tidak dikenal/);
    expect(requests).toHaveLength(0);
  });

  it("refuses the Director session and local mode, where nothing would be stored", async () => {
    expect(agentMayUse("director", "usulkan_edit_dokumen")).toBe(false);
    expect(agentMayUse("local-file", "usulkan_edit_dokumen")).toBe(false);
    const director: McpAuthContext = { agentId: "director", mode: "director_session", credential: "director", config: null };
    const local: McpAuthContext = { agentId: "local-file", mode: "file", credential: "local", config: null };
    await expect(executeMcpTool("usulkan_edit_dokumen", proposal, director)).rejects.toThrow(/tidak diizinkan/);
    await expect(executeMcpTool("usulkan_edit_dokumen", proposal, local)).rejects.toThrow(/tidak diizinkan/);
  });
});
