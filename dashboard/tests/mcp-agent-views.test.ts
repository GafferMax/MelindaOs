import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_AGENT_IDS, knowledgePathAllowed, MEDIFY_SECTIONS } from "@/lib/mcp/agents";
import type { McpAuthContext } from "@/lib/mcp/auth";
import { projectMedifyForAgent } from "@/lib/mcp/medify-view";

const readMedifySnapshot = vi.fn();
vi.mock("@/lib/medify/medify-snapshot-store", () => ({ readMedifySnapshot: (...args: unknown[]) => readMedifySnapshot(...args) }));

const { executeMcpTool } = await import("@/lib/mcp/tools");

const NOW = new Date("2026-12-01T02:00:00.000Z");
const FRESH = "2026-12-01T00:00:00.000Z";

function snapshot(diagnosis = "Demam") {
  return {
    date: "2026-12-01",
    bed: { observedAt: FRESH, wards: [{ ward: "Anggrek", kelas: "1", occupied: 4, capacity: 10 }] },
    outpatient: {
      observedAt: FRESH, periodStart: "2026-12-01", periodEnd: "2026-12-01", visitsToday: 40,
      daily: [{ date: "2026-12-01", visits: 40 }], byClinic: [{ name: "Kandungan", visits: 12 }],
      newPatients: 5, returningPatients: 35, byPayer: [{ name: "BPJS", visits: 30 }],
    },
    igd: { observedAt: FRESH, visitsToday: 8, daily: [{ date: "2026-12-01", visits: 8 }], topDiagnoses: [{ name: diagnosis, visits: 2 }] },
    inpatient: {
      observedAt: FRESH,
      daily: [{ date: "2026-12-01", admissions: 6, bor: 55 }],
      monthly: [{ month: "2026-12", admissions: 80, bor: 60, toi: 1.2, bto: 4, ndr: 2, gdr: 3 }],
    },
    finance: { observedAt: FRESH, cashToday: 1000, revenueToday: 2000, receivablesTotal: 3000, payablesTotal: 400 },
    inpatientMix: {
      observedAt: FRESH, periodStart: "2026-12-01", periodEnd: "2026-12-01",
      topDiagnoses: [{ name: "O80", count: 3 }], byWard: [{ name: "Anggrek", count: 4 }], byDpjp: [{ name: "dr. Contoh", count: 4 }],
      byPayer: [{ name: "BPJS", count: 5 }], byStatus: [{ name: "pulang", percent: 80 }], byGender: [{ name: "P", percent: 90 }],
    },
    igdMix: { observedAt: FRESH, periodStart: "2026-12-01", periodEnd: "2026-12-01", byDischarge: [], byPayer: [{ name: "Umum", count: 2 }] },
    diagnostics: {
      observedAt: FRESH, periodStart: "2026-12-01", periodEnd: "2026-12-01",
      labPk: { topTests: [], responseTime: [] }, labPa: { topTests: [], responseTime: [] },
      radiology: { topTests: [{ name: "USG", count: 7 }], responseTime: [] },
    },
    pharmacy: { observedAt: FRESH, periodStart: "2026-12-01", periodEnd: "2026-12-01", stockByUnit: [{ name: "Gudang", rupiah: 10 }], topByValue: [], topByQuantity: [], byCategory: [] },
    staff: { observedAt: FRESH, byType: [{ name: "Bidan", count: 20 }], byStatus: [{ name: "aktif", count: 40 }], activeMonthly: [], leftMonthly: [] },
    satusehat: { observedAt: FRESH, periodStart: "2026-12-01", periodEnd: "2026-12-01", globalPercent: 90, expected: 10, sent: 9, failed: 1, notSent: 0, lastUpdate: "pagi", resources: [] },
    patients: { observedAt: FRESH, total: 1000, newToday: 3, transactionsToday: 50, byPayer: [{ name: "BPJS", count: 700 }], monthlyVisits: [], newMonthly: [] },
  };
}

const view = (sections: Parameters<typeof projectMedifyForAgent>[1], receivedAt = FRESH) =>
  projectMedifyForAgent(snapshot() as Parameters<typeof projectMedifyForAgent>[0], sections, receivedAt, NOW);

describe("Medify section view", () => {
  it("returns only the listed sections", () => {
    const finance = view(["finance", "pharmacy", "payer"]);
    expect(finance.bagian).toEqual(["finance", "pharmacy", "payer"]);
    expect(finance.keuangan).toMatchObject({ cashToday: 1000 });
    expect(JSON.stringify(finance.payer)).toContain("BPJS");
    const text = JSON.stringify(finance);
    for (const hidden of ["Anggrek", "Bidan", "Demam", "USG"]) expect(text, hidden).not.toContain(hidden);
    expect(finance.segar).toBe(true);
  });

  it("keeps payer mix and IGD diagnoses out of the visit sections, and never sends named DPJP rows", () => {
    const visits = view(["bed", "outpatient", "igd_visits", "inpatient", "diagnostics"]);
    expect(visits.rawat_jalan).toMatchObject({ kunjungan_hari_ini: 40 });
    expect(JSON.stringify(visits.rawat_jalan)).not.toContain("BPJS");
    expect(visits.diagnosis_igd).toBeUndefined();
    expect(visits.keuangan).toBeUndefined();
    expect(JSON.stringify(view([...MEDIFY_SECTIONS]))).not.toContain("dr. Contoh");
  });

  it("marks a pull older than 24 hours as not fresh and still returns the allowed section", () => {
    const stale = view(["finance"], "2026-11-28T00:00:00.000Z");
    expect(stale.segar).toBe(false);
    expect(stale.catatan).toMatch(/tidak segar/);
    expect(stale.keuangan).toMatchObject({ cashToday: 1000 });
  });
});

describe("Alice's baca_medify", () => {
  const audits: Record<string, unknown>[] = [];
  const config = { store: { call: async (_command: string, args: Record<string, unknown>) => { audits.push(args); return {}; } } } as unknown as McpAuthContext["config"];
  const alice: McpAuthContext = { agentId: "alice", mode: "agent_token", credential: "alice", config };
  const pull = (diagnosis = "Demam") => readMedifySnapshot.mockResolvedValue({ status: "current", snapshot: snapshot(diagnosis), receivedAt: FRESH, checkedAt: FRESH, message: null });

  beforeEach(() => { readMedifySnapshot.mockReset(); audits.length = 0; });

  it("returns every aggregate section and writes the audit row under her own id", async () => {
    pull();
    const result = (await executeMcpTool("baca_medify", { date: "2026-12-01" }, alice, NOW)) as Record<string, unknown>;
    expect(result.bagian).toEqual([...MEDIFY_SECTIONS]);
    expect(result.keuangan).toMatchObject({ revenueToday: 2000 });
    expect(result.kepegawaian).toMatchObject({ byType: [{ name: "Bidan", count: 20 }] });
    expect(JSON.stringify(result)).not.toContain("dr. Contoh");
    expect(audits).toEqual([expect.objectContaining({ agentId: "alice", tool: "baca_medify", authorization: "allowed", authMode: "agent_token" })]);
  });

  it("refuses the call when a section holds a patient identifier", async () => {
    pull("Ny. Siti Aminah");
    await expect(executeMcpTool("baca_medify", { date: "2026-12-01" }, alice, NOW)).rejects.toThrow(/data pasien/);
  });

  it("is refused a clinical tool, with the denial audited under her id", async () => {
    await expect(executeMcpTool("baca_handover", {}, alice, NOW)).rejects.toThrow(/Akses ditolak/);
    expect(audits).toEqual([expect.objectContaining({ agentId: "alice", tool: "baca_handover", authorization: "denied" })]);
  });
});

describe("knowledge folder allow-list", () => {
  it("matches on the whole path and always hides HR and credential folders", () => {
    expect(knowledgePathAllowed("knowledge/11_MACHINE_READABLE/starkes/bab-mutu.md", ["starkes"])).toBe(true);
    expect(knowledgePathAllowed("knowledge/11_MACHINE_READABLE/starkes/hrd/sip.md", ["starkes"])).toBe(false);
    expect(knowledgePathAllowed("knowledge/07_LEGAL_REGULATORY/kredensial/register.md", ["07_legal"])).toBe(false);
    expect(knowledgePathAllowed("knowledge/01_HOSPITAL/sintetis/operasional.md", ["pedoman"])).toBe(false);
  });
});

describe("mcp-agent-token script", () => {
  const dashboard = join(import.meta.dirname, "..");
  const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/mcp-agent-token.mjs", ...args], { cwd: dashboard, encoding: "utf8" });

  it("names the same agent ids as the server", () => {
    const source = readFileSync(join(dashboard, "scripts/mcp-agent-token.mjs"), "utf8");
    const listed = /const AGENTS = \[([^\]]+)\]/.exec(source)?.[1].split(",").map((entry) => entry.trim().replace(/"/g, ""));
    expect(listed).toEqual([...EXTERNAL_AGENT_IDS]);
  });

  it("prints a token and the matching SHA-256, and refuses an unknown or removed id", () => {
    const ok = run("alice");
    expect(ok.status).toBe(0);
    const token = /^token:\s*(\S+)/m.exec(ok.stdout)?.[1];
    const sha256 = /sha256:\s*([a-f0-9]{64})/.exec(ok.stdout)?.[1];
    expect(token && sha256).toBeTruthy();
    expect(createHash("sha256").update(token ?? "").digest("hex")).toBe(sha256);
    expect(ok.stdout).toContain("MELINDAOS_MCP_AGENT_TOKENS");
    for (const id of ["director-legacy", "retired-agent", "mel-media-ops", "evelyn", "activepieces"]) {
      const bad = run(id);
      expect(bad.status, id).not.toBe(0);
      expect(bad.stdout, id).not.toMatch(/token:/);
    }
  });

  it("with --out writes the token to the file, prints only its hash, and never overwrites", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-token-"));
    try {
      const file = join(dir, "alice.token");
      const ok = run("alice", "--out", file);
      expect(ok.status).toBe(0);
      const token = readFileSync(file, "utf8").trim();
      expect(ok.stdout).not.toContain(token);
      expect(ok.stdout).not.toMatch(/^token:/m);
      expect(createHash("sha256").update(token).digest("hex")).toBe(/sha256:\s*([a-f0-9]{64})/.exec(ok.stdout)?.[1]);
      const again = run("alice", "--out", file);
      expect(again.status).not.toBe(0);
      expect(readFileSync(file, "utf8").trim()).toBe(token);
      expect(run("alice", "--out").status).not.toBe(0);
      expect(existsSync(join(dir, "undefined"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
