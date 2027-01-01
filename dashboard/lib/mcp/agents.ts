/**
 * MCP agent identities and their tool permissions. Default deny: an agent reaches only the tools its profile lists,
 * and an unknown agent id reaches none. A new specialist agent is one more entry here plus its token hash in
 * MELINDAOS_MCP_AGENT_TOKENS.
 */

export const MCP_CANONICAL_TOOLS = [
  "agent_overview",
  "daftar_dokumen",
  "cari_dokumen",
  "baca_dokumen",
  "usulkan_edit_dokumen",
  "baca_jadwal",
  "simpan_jadwal",
  "baca_jadwal_struktural",
  "baca_task_vault",
  "ubah_status_tugas",
  "baca_tugas",
  "buat_arahan",
  "baca_morning_brief",
  "terbitkan_morning_brief",
  "baca_warta",
  "terbitkan_warta",
  "baca_medify",
  "baca_handover",
  "baca_roster",
  "baca_insiden",
  "sinkronkan_halaman",
] as const;

export type McpToolName = (typeof MCP_CANONICAL_TOOLS)[number];

/** Older names that still execute; each one is authorised as the tool it stands for. */
export const MCP_TOOL_ALIASES: Readonly<Record<string, McpToolName>> = {
  knowledge_list: "daftar_dokumen",
  knowledge_search: "cari_dokumen",
  knowledge_get: "baca_dokumen",
  schedule_get: "baca_jadwal",
  schedule_replace: "simpan_jadwal",
};

/** Tools that return patient names or record numbers: only the Director's own session reaches them. */
export const CLINICAL_TOOLS: readonly McpToolName[] = ["baca_handover", "baca_roster", "baca_insiden"];

/**
 * Sections of a Medify aggregate snapshot an identity may receive from `baca_medify`.
 * `payer` is the payer mix only. `igd_visits` omits diagnosis labels. `inpatient_indicators` is monthly BOR/TOI/BTO/NDR/GDR.
 * A profile with `medifySections: null` keeps the older unsectioned view (Director, legacy token, and the older agents).
 */
export const MEDIFY_SECTIONS = [
  "bed",
  "outpatient",
  "igd_visits",
  "igd_diagnoses",
  "inpatient",
  "inpatient_indicators",
  "diagnostics",
  "finance",
  "pharmacy",
  "staff",
  "satusehat",
  "patients",
  "payer",
] as const;
export type MedifySection = (typeof MEDIFY_SECTIONS)[number];

/** Agents with their own token. */
export const EXTERNAL_AGENT_IDS = ["katt", "claude-duet", "company-docs", "alice", "grokbot", "melinda"] as const;
export type ExternalAgentId = (typeof EXTERNAL_AGENT_IDS)[number];

/**
 * Agents the Director cut off on 2026-12-29. They have no profile. MELINDAOS_MCP_AGENT_TOKENS is write-only in Vercel, so a
 * hash may still sit there under one of these ids: it is checked like any other and then dropped, so that token gets a 401
 * while the other agents keep working. Take an id out of this list once the setting no longer names it.
 */
export const REVOKED_AGENT_IDS = ["evelyn", "activepieces"] as const;

/** atlas: ChatGPT and jesse: Gemini, both only through OAuth (no static token); director: signed-in Director session; director-legacy: the old shared token; local-file: unprotected local mode. */
export type McpAgentId = ExternalAgentId | "atlas" | "jesse" | "director" | "director-legacy" | "local-file";

export type McpAgentProfile = {
  readonly id: McpAgentId;
  readonly label: string;
  readonly tools: ReadonlySet<McpToolName>;
  /** Null keeps the pre-section Medify view. An empty list means `baca_medify` is not in the profile. */
  readonly medifySections: readonly MedifySection[] | null;
  /** Null means no extra path limit (L5 is still hidden from every token). Only `melinda` sets one. */
  readonly knowledgePaths: readonly string[] | null;
};

const ADMIN_READ: McpToolName[] = ["agent_overview", "baca_jadwal", "baca_jadwal_struktural", "baca_task_vault", "baca_tugas", "baca_morning_brief", "baca_warta"];
const KNOWLEDGE_READ: McpToolName[] = ["daftar_dokumen", "cari_dokumen", "baca_dokumen"];
const ALL_TOOLS = [...MCP_CANONICAL_TOOLS];

/**
 * The only documents the public customer-service identity reads. Whole files, not folders: a file added to one of these
 * folders later stays hidden until it is listed here. Left out on purpose: tariffs, drafts, and internal procedures.
 * The website knowledge base and the three polyclinic schedule files were read in full on 2027-01-01; they carry public
 * address, contact, and published doctor hours, and no patient identifiers.
 */
export const PUBLIC_KNOWLEDGE_FILES = [
  "/knowledge/01_hospital/reference/kb-operasional-katalog-layanan-dan-fasilitas-rsia-melinda-2026.md",
  "/knowledge/01_hospital/reference/kb-operasional-website-knowledge-base-2026-07-10.md",
  "/knowledge/01_hospital/schedules/kb-operasional-jadwal-poliklinik-rsia-melinda-kediri-user-update.md",
  "/knowledge/01_hospital/schedules/kb-operasional-jadwal-reference-ringkas.md",
  "/knowledge/01_hospital/schedules/kb-operasional-sumber-jadwal-dan-prioritas.md",
  "/knowledge/02_patient_access/kb-operasional-discharge-planning-and-home-care-sop.md",
  "/knowledge/02_patient_access/kb-operasional-informed-consent-clinical-matrix.md",
  "/knowledge/03_insurance/admedika/kb-finansial-tpa-admedika.md",
  "/knowledge/03_insurance/owlexa/kb-finansial-tpa-owlexa.md",
  "/knowledge/03_insurance/coordination_of_benefits/kb-finansial-cob-and-self-pay.md",
  "/knowledge/03_insurance/eligibility/kb-finansial-eligibility-decision-tree.md",
  "/knowledge/03_insurance/guarantee/kb-finansial-guarantee-workflow.md",
  "/knowledge/03_insurance/handoff/kb-finansial-insurance-handoff.md",
  "/knowledge/03_insurance/overview/kb-finansial-insurance-terms.md",
  "/knowledge/04_bpjs/referral_and_emergency/kb-klinis-prb-program-rujuk-balik.md",
  "/knowledge/05_referral/bpjs/kb-operasional-bpjs-referral-playbook.md",
  "/knowledge/05_referral/patient_routing/kb-operasional-patient-routing-decision-tree.md",
  "/knowledge/05_referral/private_insurance/kb-operasional-private-insurance-self-pay-playbook.md",
  "/knowledge/05_referral/scenarios/kb-operasional-scenario-library-scenarios.md",
] as const;

/** Every aggregate section, still counts and totals only. */
const EXEC_MEDIFY: readonly MedifySection[] = [...MEDIFY_SECTIONS];

const profile = (
  id: McpAgentId,
  label: string,
  tools: readonly McpToolName[],
  options?: { medifySections?: readonly MedifySection[] | null; knowledgePaths?: readonly string[] | null },
): McpAgentProfile => ({
  id,
  label,
  tools: new Set(tools),
  medifySections: options?.medifySections === undefined ? null : options.medifySections,
  knowledgePaths: options?.knowledgePaths ?? null,
});

const PROFILES: Readonly<Record<McpAgentId, McpAgentProfile>> = {
  katt: profile("katt", "Katt (komunikasi dan routing)", ADMIN_READ),
  "claude-duet": profile("claude-duet", "Claude Duet (riset dan assurance)", ["agent_overview", ...KNOWLEDGE_READ, "baca_task_vault", "baca_morning_brief", "baca_warta", "baca_medify"]),
  // Alice: AI Chief of Staff to the Director. Every read except the clinical tools, and every write as an approval request
  // (each one is in CONSEQUENTIAL_TOOLS). Listed by name, so a tool added later is not granted on its own.
  alice: profile("alice", "Alice (AI Chief of Staff, tulis lewat persetujuan)", [...ADMIN_READ, ...KNOWLEDGE_READ, "baca_medify", "ubah_status_tugas", "simpan_jadwal", "buat_arahan", "terbitkan_morning_brief", "terbitkan_warta", "sinkronkan_halaman", "usulkan_edit_dokumen"], { medifySections: EXEC_MEDIFY }),
  // Company Docs bot: searches and reads every document a token may see, and proposes edits. A proposal only queues a
  // Director approval; the approved text is applied to the repository by a pull request, never by this server.
  "company-docs": profile("company-docs", "Company Docs (cari dan usulkan edit dokumen)", ["agent_overview", ...KNOWLEDGE_READ, "usulkan_edit_dokumen"], { medifySections: [] }),
  // Grokbot (xAI): non-clinical reads and two proposals, a task status and a new directive. No Medify and no publishing,
  // schedule or document write: the Director chose this scope on 2026-12-27.
  grokbot: profile("grokbot", "Grokbot (baca, usulkan status tugas dan arahan)", [...ADMIN_READ, ...KNOWLEDGE_READ, "ubah_status_tugas", "buat_arahan"], { medifySections: [] }),
  // Melinda: the customer service agent patients and the public talk to (an ElevenLabs agent). Knowledge reads only, and
  // only PUBLIC_KNOWLEDGE_FILES. No agent_overview: it reports on the whole knowledge base.
  melinda: profile("melinda", "Melinda (layanan pelanggan, dokumen publik saja)", KNOWLEDGE_READ, { medifySections: [], knowledgePaths: PUBLIC_KNOWLEDGE_FILES }),
  // Atlas (ChatGPT): every non-clinical read and no write, not even a proposal. ChatGPT cannot send a static token, so this
  // id is not in EXTERNAL_AGENT_IDS; only an OAuth grant with a ChatGPT callback runs as it (lib/mcp/oauth.ts). Listed by
  // name, so a tool added later is not granted on its own.
  atlas: profile("atlas", "Atlas (ChatGPT, baca saja)", [...ADMIN_READ, ...KNOWLEDGE_READ, "baca_medify"], { medifySections: EXEC_MEDIFY }),
  // Jesse (Gemini Enterprise, Business edition), only through its own OAuth client (lib/mcp/oauth.ts): every non-clinical
  // read, and every write as a request the Director approves.
  jesse: profile("jesse", "Jesse (Gemini, baca + tulis dengan persetujuan)", ALL_TOOLS.filter((tool) => !CLINICAL_TOOLS.includes(tool)), { medifySections: EXEC_MEDIFY }),
  "director-legacy": profile("director-legacy", "Token bersama lama (migrasi)", ALL_TOOLS.filter((tool) => !CLINICAL_TOOLS.includes(tool))),
  // A proposal is queued only from a token, so the session and local mode do not list it.
  director: profile("director", "Sesi Direktur", ALL_TOOLS.filter((tool) => tool !== "usulkan_edit_dokumen")),
  "local-file": profile("local-file", "Mode lokal tanpa login", ALL_TOOLS.filter((tool) => tool !== "usulkan_edit_dokumen")),
};

/** Folder names a profile with a folder allow-list never receives, even when the rest of the path is in that list. */
export const KNOWLEDGE_DENY_FOLDERS = ["kredensial", "credentialing", "hrd", "kepegawaian", "sdm"] as const;

/**
 * True when `path` sits in one allowed place and not in a credential or HR folder. Matching is on the whole path, so a
 * document is hidden rather than redacted: a miss looks the same as a document that does not exist.
 */
export function knowledgePathAllowed(path: string, allow: readonly string[]): boolean {
  const parts = path.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  if (parts.some((part) => (KNOWLEDGE_DENY_FOLDERS as readonly string[]).includes(part.replace(/\.[a-z0-9]+$/, "")))) return false;
  const joined = `/${parts.join("/")}`;
  return allow.some((needle) => joined.includes(needle.toLowerCase()));
}

export function agentProfile(agentId: string): McpAgentProfile | null {
  return Object.hasOwn(PROFILES, agentId) ? PROFILES[agentId as McpAgentId] : null;
}

/** The canonical tool a called name stands for, or null for a name the server does not know. */
export function canonicalTool(name: string): McpToolName | null {
  if ((MCP_CANONICAL_TOOLS as readonly string[]).includes(name)) return name as McpToolName;
  return Object.hasOwn(MCP_TOOL_ALIASES, name) ? MCP_TOOL_ALIASES[name] : null;
}

export function agentMayUse(agentId: string, name: string): boolean {
  const tool = canonicalTool(name);
  const agent = agentProfile(agentId);
  return tool !== null && agent !== null && agent.tools.has(tool);
}

export class McpAgentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpAgentConfigError";
  }
}

/**
 * Parse MELINDAOS_MCP_AGENT_TOKENS: a JSON object from an external agent id to one SHA-256 hex hash, or a list of up to
 * two during rotation. Any problem throws, so the caller fails closed instead of running on a partial map. The hashes of
 * REVOKED_AGENT_IDS are left out of the result.
 */
export function parseAgentTokenHashes(raw: string | undefined): Map<string, ExternalAgentId> {
  const hashes = new Map<string, ExternalAgentId>();
  if (raw === undefined || raw.trim() === "") return hashes;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new McpAgentConfigError("MELINDAOS_MCP_AGENT_TOKENS bukan JSON yang valid.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpAgentConfigError("MELINDAOS_MCP_AGENT_TOKENS harus berupa objek JSON.");
  }
  const seen = new Set<string>();
  for (const [agentId, value] of Object.entries(parsed)) {
    const revoked = (REVOKED_AGENT_IDS as readonly string[]).includes(agentId);
    if (!revoked && !(EXTERNAL_AGENT_IDS as readonly string[]).includes(agentId)) {
      throw new McpAgentConfigError(`Agent '${agentId}' tidak dikenal di MELINDAOS_MCP_AGENT_TOKENS.`);
    }
    const list = typeof value === "string" ? [value] : value;
    if (!Array.isArray(list) || list.length < 1 || list.length > 2) {
      throw new McpAgentConfigError(`Agent '${agentId}' harus punya satu atau dua hash token.`);
    }
    for (const entry of list) {
      const hash = typeof entry === "string" ? entry.trim().toLowerCase() : "";
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new McpAgentConfigError(`Hash token agent '${agentId}' bukan SHA-256 hex.`);
      if (seen.has(hash)) throw new McpAgentConfigError("Satu hash token dipakai lebih dari sekali.");
      seen.add(hash);
      if (!revoked) hashes.set(hash, agentId as ExternalAgentId);
    }
  }
  return hashes;
}
