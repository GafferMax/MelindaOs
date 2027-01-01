import { describe, expect, it, vi } from "vitest";
import type { KnowledgeChunk, KnowledgeDocument } from "@/lib/contracts";
import { agentProfile, PUBLIC_KNOWLEDGE_FILES } from "@/lib/mcp/agents";
import type { McpAuthContext } from "@/lib/mcp/auth";

// Synthetic documents: two public files, and one neighbour in the same folder of each kind that must stay hidden.
const doc = (path: string, docId: string, authorityLevel = "L0_OBSERVE"): KnowledgeDocument => ({
  path, category: "A", title: `Judul ${docId}`, docId, domain: "Sintetis", department: "", lastReviewed: "", tags: [],
  searchableText: `judul ${docId} prosedur sintetis`.toLowerCase(), authorityLevel,
});
const CATALOGUE = doc("knowledge/01_HOSPITAL/reference/kb-operasional-katalog-layanan-dan-fasilitas-rsia-melinda-2026.md", "KATALOG");
const ROUTING = doc("knowledge/05_REFERRAL/patient_routing/kb-operasional-patient-routing-decision-tree.md", "ROUTING");
const HIDDEN = [
  doc("knowledge/01_HOSPITAL/reference/kb-operasional-approved-static.md", "STATIC"),
  doc("knowledge/01_HOSPITAL/tariff/daftar-tarif.md", "TARIF"),
  doc("knowledge/03_INSURANCE/coordination_of_benefits/kb-finansial-excess-claim-negotiation-playbook.md", "EXCESS"),
  doc("knowledge/05_REFERRAL/patient_routing/berkas-baru.md", "BARU"),
  // A public file reclassified as clinical is hidden again.
  doc("knowledge/03_INSURANCE/owlexa/kb-finansial-tpa-owlexa.md", "OWLEXA", "L5_CLINICAL_ONLY"),
];
const chunk = (d: KnowledgeDocument, n = 0): KnowledgeChunk => ({ id: `${d.docId}#${n}`, docId: d.docId, path: d.path, title: d.title, headingPath: ["Isi"], text: `Isi ${d.docId}` });
// 300 hidden chunks rank above the public ones.
const RANKED = [...Array.from({ length: 300 }, (_, n) => chunk(HIDDEN[n % HIDDEN.length], n)), chunk(CATALOGUE), chunk(ROUTING)];

vi.mock("@/lib/repository", async (original) => ({
  ...(await original<typeof import("@/lib/repository")>()),
  loadKnowledgeDocuments: async () => [...HIDDEN, CATALOGUE, ROUTING],
  loadKnowledgeChunks: async () => RANKED,
}));
vi.mock("@/lib/ask/http", () => ({ sharedRetriever: async () => ({ search: (_q: string, limit = 8) => RANKED.slice(0, limit).map((c) => ({ chunk: c, score: 1 })) }) }));

const { executeMcpTool } = await import("@/lib/mcp/tools");
const melinda: McpAuthContext = { agentId: "melinda", mode: "agent_token", credential: "melinda", config: null };
const paths = (value: unknown) => new Set(JSON.stringify(value).match(/knowledge\/[^"]+\.md/g) ?? []);
const PUBLIC = new Set([CATALOGUE.path, ROUTING.path]);

describe("Melinda, the public customer service agent", () => {
  it("has three knowledge reads and no Medify", () => {
    const profile = agentProfile("melinda");
    expect([...(profile?.tools ?? [])].sort()).toEqual(["baca_dokumen", "cari_dokumen", "daftar_dokumen"]);
    expect(profile?.medifySections).toEqual([]);
    expect(profile?.knowledgePaths).toBe(PUBLIC_KNOWLEDGE_FILES);
  });

  it("is scoped to whole files, never a folder", () => {
    expect(new Set(PUBLIC_KNOWLEDGE_FILES).size).toBe(15);
    for (const file of PUBLIC_KNOWLEDGE_FILES) expect(file).toMatch(/^\/knowledge\/0[1-5]_[a-z0-9_/-]+\.md$/);
  });

  it("lists and searches the public files only", async () => {
    const listed = (await executeMcpTool("daftar_dokumen", {}, melinda)) as { total: number };
    expect(listed.total).toBe(2);
    expect(paths(listed)).toEqual(PUBLIC);
    const found = (await executeMcpTool("cari_dokumen", { query: "sintetis" }, melinda)) as { documents: unknown; chunks: unknown };
    expect(paths(found.documents)).toEqual(PUBLIC);
    // Found although 300 hidden chunks rank higher.
    expect(paths(found.chunks)).toEqual(PUBLIC);
  });

  it("answers a hidden document like a missing one, by path or by id", async () => {
    for (const { path, docId } of HIDDEN) for (const target of [path, docId]) {
      await expect(executeMcpTool("baca_dokumen", { path: target }, melinda), target).rejects.toThrow(/tidak ditemukan/);
    }
    await expect(executeMcpTool("baca_dokumen", { path: "KATALOG" }, melinda)).resolves.toMatchObject({ status: "ok" });
  });

  it("is refused every other tool", async () => {
    for (const tool of ["agent_overview", "baca_tugas", "baca_medify", "baca_handover", "buat_arahan", "usulkan_edit_dokumen"]) {
      await expect(executeMcpTool(tool, {}, melinda), tool).rejects.toThrow(/Akses ditolak/);
    }
  });
});
