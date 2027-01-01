import { describe, expect, it, vi } from "vitest";
import type { KnowledgeChunk, KnowledgeDocument } from "@/lib/contracts";
import { agentProfile, PUBLIC_KNOWLEDGE_FILES } from "@/lib/mcp/agents";
import type { McpAuthContext } from "@/lib/mcp/auth";
import { findPatientIdentifiers } from "@/lib/phi-guard";

// Synthetic documents: public files, and one neighbour in the same folder of each kind that must stay hidden.
const doc = (path: string, docId: string, body: string, authorityLevel = "L0_OBSERVE"): KnowledgeDocument => ({
  path, category: "A", title: `Judul ${docId}`, docId, domain: "Sintetis", department: "", lastReviewed: "", tags: [],
  searchableText: `judul ${docId} prosedur sintetis ${body}`.toLowerCase(), authorityLevel,
});
const CATALOGUE = doc(
  "knowledge/01_HOSPITAL/reference/kb-operasional-katalog-layanan-dan-fasilitas-rsia-melinda-2026.md",
  "KATALOG",
  "Poliklinik rawat jalan dan konsultasi.",
);
const WEBSITE = doc(
  "knowledge/01_HOSPITAL/reference/kb-operasional-website-knowledge-base-2026-07-10.md",
  "WEBSITE",
  "Contact Address Balowerti II No. 59 Kota Kediri. Doctors and schedules.",
);
const SCHEDULE = doc(
  "knowledge/01_HOSPITAL/schedules/kb-operasional-jadwal-poliklinik-rsia-melinda-kediri-user-update.md",
  "JADWAL",
  "Jadwal praktik dr. Contoh Sp.OG Senin 18.30 WIB. Klinik spesialis anak.",
);
const ROUTING = doc("knowledge/05_REFERRAL/patient_routing/kb-operasional-patient-routing-decision-tree.md", "ROUTING", "Rujukan pasien.");
const HIDDEN = [
  doc("knowledge/01_HOSPITAL/reference/kb-operasional-approved-static.md", "STATIC", "Draft address."),
  doc("knowledge/01_HOSPITAL/hospital_sop/kb-operasional-pedoman-hpk.md", "HPK", "Jam besuk internal."),
  doc("knowledge/01_HOSPITAL/tariff/daftar-tarif.md", "TARIF", "Tarif rawat jalan."),
  doc("knowledge/03_INSURANCE/coordination_of_benefits/kb-finansial-excess-claim-negotiation-playbook.md", "EXCESS", "Klaim internal."),
  doc("knowledge/03_INSURANCE/overview/kb-finansial-insurance-governing-spec.md", "GOVERN", "Spesifikasi internal."),
  doc("knowledge/04_BPJS/referral_and_emergency/kb-operasional-hfis-dan-bridging-antrean-mobile-jkn.md", "HFIS", "Prosedur internal."),
  doc("knowledge/05_REFERRAL/patient_routing/berkas-baru.md", "BARU", "Berkas baru."),
  doc("knowledge/06_CLINICAL_SAFETY/sintetis/kb-klinis-sop-sintetis.md", "KLINIS", "SOP klinis."),
  doc("knowledge/07_LEGAL_REGULATORY/core/kb-manajemen-internal.md", "LEGAL", "Dokumen legal internal."),
  // A public file reclassified as clinical is hidden again.
  doc("knowledge/03_INSURANCE/owlexa/kb-finansial-tpa-owlexa.md", "OWLEXA", "Owlexa.", "L5_CLINICAL_ONLY"),
];
const PUBLIC_DOCS = [CATALOGUE, WEBSITE, SCHEDULE, ROUTING];
const chunk = (d: KnowledgeDocument, n = 0): KnowledgeChunk => ({
  id: `${d.docId}#${n}`, docId: d.docId, path: d.path, title: d.title, headingPath: ["Isi"],
  text: `Isi ${d.docId} prosedur sintetis ${d.searchableText}`,
});
// 300 hidden chunks rank above the public ones.
const RANKED = [...Array.from({ length: 300 }, (_, n) => chunk(HIDDEN[n % HIDDEN.length], n)), ...PUBLIC_DOCS.map((d) => chunk(d))];

vi.mock("@/lib/repository", async (original) => ({
  ...(await original<typeof import("@/lib/repository")>()),
  loadKnowledgeDocuments: async () => [...HIDDEN, ...PUBLIC_DOCS],
  loadKnowledgeChunks: async () => RANKED,
}));
vi.mock("@/lib/ask/http", () => ({
  sharedRetriever: async () => ({
    search: (query: string, limit = 8) => {
      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
      return RANKED.filter((c) => tokens.some((token) => `${c.title} ${c.text}`.toLowerCase().includes(token)))
        .slice(0, limit)
        .map((c) => ({ chunk: c, score: 1 }));
    },
  }),
}));

const { executeMcpTool } = await import("@/lib/mcp/tools");
const melinda: McpAuthContext = { agentId: "melinda", mode: "agent_token", credential: "melinda", config: null };
const paths = (value: unknown) => new Set(JSON.stringify(value).match(/knowledge\/[^"]+\.md/g) ?? []);
const PUBLIC = new Set(PUBLIC_DOCS.map((d) => d.path));

describe("Melinda, the public customer service agent", () => {
  it("has three knowledge reads and no Medify", () => {
    const profile = agentProfile("melinda");
    expect([...(profile?.tools ?? [])].sort()).toEqual(["baca_dokumen", "cari_dokumen", "daftar_dokumen"]);
    expect(profile?.medifySections).toEqual([]);
    expect(profile?.knowledgePaths).toBe(PUBLIC_KNOWLEDGE_FILES);
  });

  it("is scoped to whole files, never a folder", () => {
    expect(new Set(PUBLIC_KNOWLEDGE_FILES).size).toBe(19);
    for (const file of PUBLIC_KNOWLEDGE_FILES) expect(file).toMatch(/^\/knowledge\/0[1-5]_[a-z0-9_/-]+\.md$/);
    expect(PUBLIC_KNOWLEDGE_FILES).toEqual(expect.arrayContaining([
      "/knowledge/01_hospital/reference/kb-operasional-website-knowledge-base-2026-07-10.md",
      "/knowledge/01_hospital/schedules/kb-operasional-jadwal-poliklinik-rsia-melinda-kediri-user-update.md",
      "/knowledge/01_hospital/schedules/kb-operasional-jadwal-reference-ringkas.md",
      "/knowledge/01_hospital/schedules/kb-operasional-sumber-jadwal-dan-prioritas.md",
    ]));
  });

  it("lists and searches the public files only", async () => {
    const listed = (await executeMcpTool("daftar_dokumen", {}, melinda)) as { total: number };
    expect(listed.total).toBe(PUBLIC_DOCS.length);
    expect(paths(listed)).toEqual(PUBLIC);
    const found = (await executeMcpTool("cari_dokumen", { query: "sintetis" }, melinda)) as { documents: unknown; chunks: unknown };
    expect(paths(found.documents)).toEqual(PUBLIC);
    // Found although 300 hidden chunks rank higher.
    expect(paths(found.chunks)).toEqual(PUBLIC);
  });

  it("filters daftar_dokumen by a keyword that appears in the document body", async () => {
    const listed = (await executeMcpTool("daftar_dokumen", { q: "balowerti" }, melinda)) as { total: number; documents: { path: string }[] };
    expect(listed.total).toBe(1);
    expect(listed.documents.map((document) => document.path)).toEqual([WEBSITE.path]);
    const byAlias = (await executeMcpTool("daftar_dokumen", { q: "alamat" }, melinda)) as { documents: { path: string }[] };
    expect(byAlias.documents.map((document) => document.path)).toEqual([WEBSITE.path]);
  });

  it("finds the address and schedule documents, and does not treat alamat as rawat jalan", async () => {
    const address = (await executeMcpTool("cari_dokumen", { query: "alamat" }, melinda)) as { documents: { path: string; snippet: string }[]; chunks: { path: string; text: string }[] };
    expect(address.documents.map((document) => document.path)).toEqual([WEBSITE.path]);
    expect(address.documents[0]?.snippet).toMatch(/balowerti|address/);
    expect(address.documents.map((document) => document.path)).not.toContain(CATALOGUE.path);
    expect(new Set(address.chunks.map((chunk) => chunk.path))).toEqual(new Set([WEBSITE.path]));

    const schedule = (await executeMcpTool("cari_dokumen", { query: "jadwal dokter" }, melinda)) as { documents: { path: string }[] };
    expect(schedule.documents.map((document) => document.path)).toEqual(expect.arrayContaining([SCHEDULE.path, WEBSITE.path]));
    expect(schedule.documents[0]?.path === SCHEDULE.path || schedule.documents[0]?.path === WEBSITE.path).toBe(true);

    const doctor = (await executeMcpTool("cari_dokumen", { query: "Contoh Sp.OG" }, melinda)) as { documents: { path: string }[] };
    expect(doctor.documents.map((document) => document.path)).toContain(SCHEDULE.path);
  });

  it("reads the public website and schedule documents", async () => {
    await expect(executeMcpTool("baca_dokumen", { path: WEBSITE.path }, melinda)).resolves.toMatchObject({ status: "ok", document: { path: WEBSITE.path } });
    await expect(executeMcpTool("baca_dokumen", { path: SCHEDULE.docId }, melinda)).resolves.toMatchObject({ status: "ok", document: { path: SCHEDULE.path } });
    await expect(executeMcpTool("baca_dokumen", { path: "KATALOG" }, melinda)).resolves.toMatchObject({ status: "ok" });
  });

  it("answers a hidden document like a missing one, by path or by id", async () => {
    for (const { path, docId } of HIDDEN) for (const target of [path, docId]) {
      await expect(executeMcpTool("baca_dokumen", { path: target }, melinda), target).rejects.toThrow(/tidak ditemukan/);
    }
    const listed = (await executeMcpTool("daftar_dokumen", { q: "internal" }, melinda)) as { total: number };
    expect(listed.total).toBe(0);
    const searched = (await executeMcpTool("cari_dokumen", { query: "internal" }, melinda)) as { documents: unknown[]; chunks: unknown[] };
    expect(searched.documents).toEqual([]);
    expect(searched.chunks).toEqual([]);
  });

  it("keeps newly exposed public documents free of patient identifiers", () => {
    for (const document of [WEBSITE, SCHEDULE]) {
      expect(findPatientIdentifiers(`${document.title} ${document.searchableText}`)).toEqual([]);
    }
  });

  it("is refused every other tool", async () => {
    for (const tool of ["agent_overview", "baca_tugas", "baca_medify", "baca_handover", "buat_arahan", "usulkan_edit_dokumen"]) {
      await expect(executeMcpTool(tool, {}, melinda), tool).rejects.toThrow(/Akses ditolak/);
    }
  });
});
