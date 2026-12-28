import { describe, expect, it, vi } from "vitest";
import type { KnowledgeChunk, KnowledgeDocument } from "@/lib/contracts";
import type { McpAuthContext } from "@/lib/mcp/auth";

// Synthetic documents only: one L5_CLINICAL_ONLY clinical SOP and one ordinary administrative document.
const doc = (path: string, docId: string, title: string, authorityLevel?: string): KnowledgeDocument => ({
  path, category: "A", title, docId, domain: "Sintetis", department: "", lastReviewed: "", tags: [],
  searchableText: `${title} ${docId} prosedur sintetis`.toLowerCase(), ...(authorityLevel ? { authorityLevel } : {}),
});
const CLINICAL = doc("knowledge/06_CLINICAL_SAFETY/sintetis/kb-klinis-sop-sintetis.md", "SOP-KLI-SINTETIS", "SOP Klinis Sintetis", "L5_CLINICAL_ONLY");
const ADMIN = doc("knowledge/01_HOSPITAL/sintetis/kb-operasional-sintetis.md", "SOP-OPS-SINTETIS", "SOP Operasional Sintetis", "L0_OBSERVE");
const chunk = (d: KnowledgeDocument): KnowledgeChunk => ({ id: `${d.docId}#isi`, docId: d.docId, path: d.path, title: d.title, headingPath: ["Isi"], text: `Isi ${d.title}` });

vi.mock("@/lib/repository", async (original) => ({
  ...(await original<typeof import("@/lib/repository")>()),
  loadKnowledgeDocuments: async () => [CLINICAL, ADMIN],
  loadKnowledgeChunks: async () => [chunk(CLINICAL), chunk(ADMIN)],
}));
vi.mock("@/lib/ask/http", () => ({ sharedRetriever: async () => ({ search: () => [CLINICAL, ADMIN].map((d) => ({ chunk: chunk(d), score: 1 })) }) }));

const { executeMcpTool } = await import("@/lib/mcp/tools");

const tokens: McpAuthContext[] = [
  { agentId: "director-legacy", mode: "master_token", credential: "shared", config: null },
  { agentId: "director-legacy", mode: "master_token", credential: "grokbot", config: null },
  { agentId: "claude-duet", mode: "agent_token", config: null },
];
const director: McpAuthContext = { agentId: "director", mode: "director_session", config: null };
const paths = (value: unknown) => JSON.stringify(value).match(/knowledge\/[^"]+\.md/g) ?? [];

describe("L5_CLINICAL_ONLY documents over MCP", () => {
  it.each(tokens.map((ctx) => [`${ctx.agentId}/${ctx.credential ?? ctx.mode}`, ctx] as const))("are hidden from the token %s in list, search and read", async (_label, ctx) => {
    expect(paths(await executeMcpTool("daftar_dokumen", {}, ctx))).toEqual([ADMIN.path]);
    expect(new Set(paths(await executeMcpTool("cari_dokumen", { query: "sintetis" }, ctx)))).toEqual(new Set([ADMIN.path]));
    for (const target of [CLINICAL.path, CLINICAL.docId, "06_CLINICAL_SAFETY/sintetis/kb-klinis-sop-sintetis.md"]) {
      await expect(executeMcpTool("baca_dokumen", { path: target }, ctx)).rejects.toThrow(/tidak ditemukan/);
    }
    await expect(executeMcpTool("baca_dokumen", { path: ADMIN.docId }, ctx)).resolves.toMatchObject({ status: "ok" });
  });

  it.each([["the Director session", director], ["the full-access Activepieces token", { agentId: "activepieces", mode: "agent_token", config: null }]] as [string, McpAuthContext][])("stay visible to %s", async (_label, caller) => {
    expect(new Set(paths(await executeMcpTool("daftar_dokumen", {}, caller)))).toEqual(new Set([CLINICAL.path, ADMIN.path]));
    expect(new Set(paths(await executeMcpTool("cari_dokumen", { query: "sintetis" }, caller)))).toEqual(new Set([CLINICAL.path, ADMIN.path]));
    await expect(executeMcpTool("baca_dokumen", { path: CLINICAL.docId }, caller)).resolves.toMatchObject({ status: "ok", document: { authorityLevel: "L5_CLINICAL_ONLY" } });
  });
});
