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

/** Tools that return patient names or record numbers: only the Director's own session reaches them. */
export const CLINICAL_TOOLS: readonly McpToolName[] = ["baca_handover", "baca_roster", "baca_insiden"];

/**
 * Sections of a Medify aggregate snapshot returned by `baca_medify`.
 * `payer` is the payer mix only. `igd_visits` omits diagnosis labels. `inpatient_indicators` is monthly BOR/TOI/BTO/NDR/GDR.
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

/** Agents with their own bearer token. */
export const EXTERNAL_AGENT_IDS = ["agent"] as const;
export type ExternalAgentId = (typeof EXTERNAL_AGENT_IDS)[number];

/**
 * agent-read: read-only DB-issued token preset; claude-oauth: read-only OAuth connector;
 * director: signed-in Director session; local-file: unprotected local mode.
 */
export type McpAgentId = ExternalAgentId | "agent-read" | "claude-oauth" | "director" | "local-file";

export type McpAgentProfile = {
  readonly id: McpAgentId;
  readonly label: string;
  readonly tools: ReadonlySet<McpToolName>;
};

const KNOWLEDGE_READ: McpToolName[] = ["daftar_dokumen", "cari_dokumen", "baca_dokumen"];
const ALL_TOOLS = [...MCP_CANONICAL_TOOLS];

const profile = (
  id: McpAgentId,
  label: string,
  tools: readonly McpToolName[],
): McpAgentProfile => ({
  id,
  label,
  tools: new Set(tools),
});

const PROFILES: Readonly<Record<McpAgentId, McpAgentProfile>> = {
  // Generic bearer-token agent: every tool a token may hold (all reads, every aggregate Medify section, and every write
  // as an approval request in CONSEQUENTIAL_TOOLS). The clinical tools stay with the Director session.
  agent: profile("agent", "Agent MelindaOS (baca dan tulis lewat persetujuan)", ALL_TOOLS.filter((tool) => !CLINICAL_TOOLS.includes(tool))),
  // Read-only DB-issued token profile. Not in EXTERNAL_AGENT_IDS, so MELINDAOS_MCP_AGENT_TOKENS refuses it.
  "agent-read": profile("agent-read", "Agent MelindaOS (baca saja)", ["agent_overview", ...KNOWLEDGE_READ, "baca_task_vault", "baca_morning_brief", "baca_warta", "baca_medify"]),
  // Read-only OAuth connector profile for claude.ai. Not in EXTERNAL_AGENT_IDS, so MELINDAOS_MCP_AGENT_TOKENS refuses it.
  "claude-oauth": profile("claude-oauth", "Konektor OAuth claude.ai (baca saja)", ["agent_overview", ...KNOWLEDGE_READ, "baca_task_vault", "baca_morning_brief", "baca_warta", "baca_medify"]),
  // A proposal is queued only from a token, so the session and local mode do not list it.
  director: profile("director", "Sesi Direktur", ALL_TOOLS.filter((tool) => tool !== "usulkan_edit_dokumen")),
  "local-file": profile("local-file", "Mode lokal tanpa login", ALL_TOOLS.filter((tool) => tool !== "usulkan_edit_dokumen")),
};

export function agentProfile(agentId: string): McpAgentProfile | null {
  return Object.hasOwn(PROFILES, agentId) ? PROFILES[agentId as McpAgentId] : null;
}

/** The canonical tool a called name stands for, or null for a name the server does not know. */
export function canonicalTool(name: string): McpToolName | null {
  return (MCP_CANONICAL_TOOLS as readonly string[]).includes(name) ? (name as McpToolName) : null;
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
