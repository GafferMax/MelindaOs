/**
 * MCP agent identities and their tool permissions. Default deny: an agent reaches only the tools its profile lists,
 * and an unknown agent id reaches none. A new specialist agent is one more entry here plus its token hash in
 * MELINDAOS_MCP_AGENT_TOKENS or, for an Ops bot, in that bot's own MELINDAOS_MCP_MEL_*_TOKEN_HASH variable.
 *
 * The ten MelindaOS Ops bots each have their own id. They are read-only and aggregate-only, and they are not the older
 * Grok Fleet that still shares `grok-ops` (see docs/guides/grok-fleet-prompts.md). Ops bots do not report to each other:
 * hub-only, through Katt.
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
 * A profile with `medifySections: null` keeps the older unsectioned view (Director, legacy token, and the pre-Ops agents).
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

/** The ten Ops bots. Each one is its own agent id; none of them is `grok-ops` or `director-legacy`. */
export const OPS_BOT_IDS = [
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
] as const;
export type OpsBotId = (typeof OPS_BOT_IDS)[number];

/** SHA-256 hex of that bot's token. One hash, or two comma-separated hashes while a token is rotating. */
export const OPS_BOT_TOKEN_ENV: Readonly<Record<OpsBotId, string>> = {
  "mel-exec-ops": "MELINDAOS_MCP_MEL_EXEC_OPS_TOKEN_HASH",
  "mel-finance-ops": "MELINDAOS_MCP_MEL_FINANCE_OPS_TOKEN_HASH",
  "mel-hospital-ops": "MELINDAOS_MCP_MEL_HOSPITAL_OPS_TOKEN_HASH",
  "mel-quality-ops": "MELINDAOS_MCP_MEL_QUALITY_OPS_TOKEN_HASH",
  "mel-medical-ops": "MELINDAOS_MCP_MEL_MEDICAL_OPS_TOKEN_HASH",
  "mel-legal-ops": "MELINDAOS_MCP_MEL_LEGAL_OPS_TOKEN_HASH",
  "mel-people-ops": "MELINDAOS_MCP_MEL_PEOPLE_OPS_TOKEN_HASH",
  "mel-claims-ops": "MELINDAOS_MCP_MEL_CLAIMS_OPS_TOKEN_HASH",
  "mel-service-ops": "MELINDAOS_MCP_MEL_SERVICE_OPS_TOKEN_HASH",
  "mel-media-ops": "MELINDAOS_MCP_MEL_MEDIA_OPS_TOKEN_HASH",
};

/** Agents with their own token. */
export const EXTERNAL_AGENT_IDS = ["katt", "atlasdot", "claude-duet", "grok-ops", "company-docs", "alice", ...OPS_BOT_IDS] as const;
export type ExternalAgentId = (typeof EXTERNAL_AGENT_IDS)[number];

/** director: signed-in Director session; director-legacy: the old shared token; local-file: unprotected local mode. */
export type McpAgentId = ExternalAgentId | "director" | "director-legacy" | "local-file";

export type McpAgentProfile = {
  readonly id: McpAgentId;
  readonly label: string;
  readonly tools: ReadonlySet<McpToolName>;
  /** Null keeps the pre-section Medify view. An empty list means `baca_medify` is not in the profile. */
  readonly medifySections: readonly MedifySection[] | null;
  /** Null means no extra path limit (L5 is still hidden from every token). Set only on Ops bots that read knowledge. */
  readonly knowledgePaths: readonly string[] | null;
};

const ADMIN_READ: McpToolName[] = ["agent_overview", "baca_jadwal", "baca_jadwal_struktural", "baca_task_vault", "baca_tugas", "baca_morning_brief", "baca_warta"];
const KNOWLEDGE_READ: McpToolName[] = ["daftar_dokumen", "cari_dokumen", "baca_dokumen"];
const ALL_TOOLS = [...MCP_CANONICAL_TOOLS];

/** Executive brief and BSC: every aggregate section, still counts and totals only. */
const EXEC_MEDIFY: readonly MedifySection[] = [...MEDIFY_SECTIONS];
const KNOWLEDGE_MUTU = ["starkes", "/mutu", "pmkp", "akreditasi"];
const KNOWLEDGE_PEDOMAN = ["pedoman", "pnpk", "panduan-klinis", "panduan_klinis"];
const KNOWLEDGE_REGULASI = ["07_legal", "/regulasi", "perizinan", "legal_regulatory", "legal-regulatory"];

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
  atlasdot: profile("atlasdot", "AtlasDot (koordinasi eksekutif)", [...ADMIN_READ, ...KNOWLEDGE_READ, "baca_medify", "ubah_status_tugas", "simpan_jadwal"]),
  "claude-duet": profile("claude-duet", "Claude Duet (riset dan assurance)", ["agent_overview", ...KNOWLEDGE_READ, "baca_task_vault", "baca_morning_brief", "baca_warta", "baca_medify"]),
  // Alice: AI Chief of Staff to the Director. Every read except the clinical tools, and every write as an approval request
  // (each one is in CONSEQUENTIAL_TOOLS). Listed by name, so a tool added later is not granted on its own.
  alice: profile("alice", "Alice (AI Chief of Staff, tulis lewat persetujuan)", [...ADMIN_READ, ...KNOWLEDGE_READ, "baca_medify", "ubah_status_tugas", "simpan_jadwal", "buat_arahan", "terbitkan_morning_brief", "terbitkan_warta", "sinkronkan_halaman", "usulkan_edit_dokumen"], { medifySections: EXEC_MEDIFY }),
  // Older Grok Fleet (ATLAS, AEGIS, FLOW, …). Not one of the ten Ops bots, and not a least-privilege profile.
  "grok-ops": profile("grok-ops", "Grok Fleet bersama (bukan bot Ops)", [...ADMIN_READ, "baca_medify", "ubah_status_tugas", "sinkronkan_halaman"]),
  // Company Docs bot: searches and reads every document a token may see, and proposes edits. A proposal only queues a
  // Director approval; the approved text is applied to the repository by a pull request, never by this server.
  "company-docs": profile("company-docs", "Company Docs (cari dan usulkan edit dokumen)", ["agent_overview", ...KNOWLEDGE_READ, "usulkan_edit_dokumen"], { medifySections: [] }),
  "mel-exec-ops": profile("mel-exec-ops", "Executive Ops (ringkas eksekutif, BSC)", ["agent_overview", "baca_morning_brief", "baca_warta", "baca_task_vault", "baca_tugas", "baca_jadwal_struktural", "baca_medify"], { medifySections: EXEC_MEDIFY }),
  "mel-finance-ops": profile("mel-finance-ops", "Finance Ops (agregat keuangan)", ["agent_overview", "baca_task_vault", "baca_morning_brief", "baca_medify"], { medifySections: ["finance", "pharmacy", "payer"] }),
  "mel-hospital-ops": profile("mel-hospital-ops", "Hospital Ops (BOR/ALOS, alur pasien)", ["agent_overview", "baca_task_vault", "baca_tugas", "baca_jadwal_struktural", "baca_morning_brief", "baca_medify"], { medifySections: ["bed", "outpatient", "igd_visits", "igd_diagnoses", "inpatient", "diagnostics"] }),
  "mel-quality-ops": profile("mel-quality-ops", "Quality Ops (INM, mutu, akreditasi)", ["agent_overview", "baca_task_vault", "baca_tugas", "baca_morning_brief", "baca_medify", ...KNOWLEDGE_READ], { medifySections: ["inpatient_indicators"], knowledgePaths: KNOWLEDGE_MUTU }),
  "mel-medical-ops": profile("mel-medical-ops", "Medical Ops (pedoman dan literatur)", ["agent_overview", ...KNOWLEDGE_READ], { medifySections: [], knowledgePaths: KNOWLEDGE_PEDOMAN }),
  "mel-legal-ops": profile("mel-legal-ops", "Legal Ops (regulasi)", ["agent_overview", "baca_task_vault", ...KNOWLEDGE_READ], { medifySections: [], knowledgePaths: KNOWLEDGE_REGULASI }),
  "mel-people-ops": profile("mel-people-ops", "People Ops (agregat kepegawaian)", ["agent_overview", "baca_task_vault", "baca_jadwal_struktural", "baca_medify"], { medifySections: ["staff"] }),
  "mel-claims-ops": profile("mel-claims-ops", "Claims Ops (payer dan SATUSEHAT)", ["agent_overview", "baca_task_vault", "baca_medify"], { medifySections: ["payer", "satusehat"] }),
  "mel-service-ops": profile("mel-service-ops", "Service Ops (waktu tunggu, kunjungan)", ["agent_overview", "baca_task_vault", "baca_warta", "baca_medify"], { medifySections: ["outpatient", "igd_visits", "patients"] }),
  "mel-media-ops": profile("mel-media-ops", "Media Ops (komunikasi publik)", ["agent_overview", "baca_warta"], { medifySections: [], knowledgePaths: null }),
  "director-legacy": profile("director-legacy", "Token bersama lama (migrasi)", ALL_TOOLS.filter((tool) => !CLINICAL_TOOLS.includes(tool))),
  // A proposal is queued only from a token, so the session and local mode do not list it.
  director: profile("director", "Sesi Direktur", ALL_TOOLS.filter((tool) => tool !== "usulkan_edit_dokumen")),
  "local-file": profile("local-file", "Mode lokal tanpa login", ALL_TOOLS.filter((tool) => tool !== "usulkan_edit_dokumen")),
};

/** Folder names an Ops knowledge bot never receives, even when the rest of the path is in its allow-list. */
export const KNOWLEDGE_DENY_FOLDERS = ["kredensial", "credentialing", "hrd", "kepegawaian", "sdm"] as const;

export function isOpsBot(agentId: string): agentId is OpsBotId {
  return (OPS_BOT_IDS as readonly string[]).includes(agentId);
}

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
 * two during rotation. Any problem throws, so the caller fails closed instead of running on a partial map.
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
  for (const [agentId, value] of Object.entries(parsed)) {
    if (!(EXTERNAL_AGENT_IDS as readonly string[]).includes(agentId)) {
      throw new McpAgentConfigError(`Agent '${agentId}' tidak dikenal di MELINDAOS_MCP_AGENT_TOKENS.`);
    }
    const list = typeof value === "string" ? [value] : value;
    if (!Array.isArray(list) || list.length < 1 || list.length > 2) {
      throw new McpAgentConfigError(`Agent '${agentId}' harus punya satu atau dua hash token.`);
    }
    for (const entry of list) {
      const hash = typeof entry === "string" ? entry.trim().toLowerCase() : "";
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new McpAgentConfigError(`Hash token agent '${agentId}' bukan SHA-256 hex.`);
      if (hashes.has(hash)) throw new McpAgentConfigError("Satu hash token dipakai lebih dari sekali.");
      hashes.set(hash, agentId as ExternalAgentId);
    }
  }
  return hashes;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** One or two SHA-256 hashes from a per-bot env value. Blank is "not set". Anything else malformed throws. */
function hashesFromEnvValue(agentId: string, envName: string, raw: string): string[] {
  const list = raw.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (list.length < 1 || list.length > 2) {
    throw new McpAgentConfigError(`${envName} harus berisi satu atau dua hash SHA-256.`);
  }
  for (const hash of list) {
    if (!SHA256_HEX.test(hash)) throw new McpAgentConfigError(`Hash token agent '${agentId}' di ${envName} bukan SHA-256 hex.`);
  }
  return list;
}

/**
 * Agent token hashes from MELINDAOS_MCP_AGENT_TOKENS plus each Ops bot's own env var. An Ops bot set in both places, or
 * the same hash used twice, throws so the server fails closed instead of guessing which credential won.
 */
export function collectAgentTokenHashes(env: Record<string, string | undefined>): Map<string, ExternalAgentId> {
  const hashes = parseAgentTokenHashes(env.MELINDAOS_MCP_AGENT_TOKENS);
  const fromJson = new Set(hashes.values());
  for (const agentId of OPS_BOT_IDS) {
    const envName = OPS_BOT_TOKEN_ENV[agentId];
    const raw = env[envName];
    if (raw === undefined || raw.trim() === "") continue;
    if (fromJson.has(agentId)) {
      throw new McpAgentConfigError(`Hash ${agentId} ada di MELINDAOS_MCP_AGENT_TOKENS dan di ${envName}. Pilih satu.`);
    }
    for (const hash of hashesFromEnvValue(agentId, envName, raw)) {
      if (hashes.has(hash)) throw new McpAgentConfigError("Satu hash token dipakai lebih dari sekali.");
      hashes.set(hash, agentId);
    }
  }
  return hashes;
}
