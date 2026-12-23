import { requirePermission } from "../access/access-api";
import { DirectorApiError, jsonResponse, objectBody, rateLimit, readBoundedJson } from "../director/director-api";
import { DirectorStoreError } from "../director/director-store";
import { findPatientIdentifiers, identifierLabels } from "../phi-guard";
import {
  createMcpToken,
  listMcpTokens,
  MCP_TOKEN_PRESETS,
  revokeMcpToken,
  type McpTokenPreset,
} from "./tokens-store";
import { UUID_PATTERN } from "./tool-schemas";

function storeFailure(error: unknown): never {
  if (error instanceof DirectorStoreError) {
    if (error.code === "missing_function") {
      throw new DirectorApiError(
        503,
        "Tabel token agent MCP belum diterapkan di database. Jalankan migrasi 202612230001 terlebih dahulu.",
      );
    }
    if (error.code === "too_many_tokens") {
      throw new DirectorApiError(
        409,
        "Maksimal 50 token agent aktif. Cabut token yang tidak dipakai terlebih dahulu.",
      );
    }
    if (error.code === "conflict") {
      throw new DirectorApiError(409, "Token ini sudah dicabut.");
    }
    if (error.code === "not_found") {
      throw new DirectorApiError(404, "Token tidak ditemukan.");
    }
    throw new DirectorApiError(503, "Layanan token agent MCP belum tersedia.");
  }
  throw error;
}

function validateLabel(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new DirectorApiError(400, "Label token wajib diisi.");
  }
  const clean = raw.replace(/\p{Cf}/gu, "").trim();
  if (clean.length < 2 || clean.length > 60) {
    throw new DirectorApiError(400, "Label token harus 2–60 karakter.");
  }
  const phi = findPatientIdentifiers(clean);
  if (phi.length > 0) {
    throw new DirectorApiError(
      400,
      `Label token tidak boleh memuat indikator data pasien (${phi.map((id) => identifierLabels[id]).join(", ")}).`,
    );
  }
  return clean;
}

function validatePreset(raw: unknown): McpTokenPreset {
  if (typeof raw !== "string" || !(MCP_TOKEN_PRESETS as readonly string[]).includes(raw)) {
    throw new DirectorApiError(400, "Preset token tidak valid.");
  }
  return raw as McpTokenPreset;
}

/** `GET /api/director/mcp-tokens` — list all self-service MCP tokens (no secret hashes). */
export async function handleListMcpTokens(request: Request): Promise<Response> {
  const { config } = await requirePermission(request, "director.only");
  const tokens = await listMcpTokens(config).catch(storeFailure);
  return jsonResponse({ tokens, endpoint: `${config.origin}/api/mcp` });
}

/** `POST /api/director/mcp-tokens` — create a new self-service MCP token; `rawToken` is returned once. */
export async function handleCreateMcpToken(request: Request): Promise<Response> {
  const { config, reviewerId } = await requirePermission(request, "director.only", true);
  await rateLimit(config, `mcp-token-create:${reviewerId}`, 30, 3600);
  const body = objectBody(await readBoundedJson(request, 2048), ["label", "preset"], []);
  const label = validateLabel(body.label);
  const preset = validatePreset(body.preset);
  const { token, rawToken } = await createMcpToken(config, {
    label,
    preset,
    createdBy: `director:${reviewerId}`,
  }).catch(storeFailure);
  return jsonResponse({ token, rawToken, endpoint: `${config.origin}/api/mcp` }, 201);
}

/** `POST /api/director/mcp-tokens/[id]/revoke` — permanently revoke a self-service MCP token. */
export async function handleRevokeMcpToken(request: Request, id: string): Promise<Response> {
  const { config, reviewerId } = await requirePermission(request, "director.only", true);
  await rateLimit(config, `mcp-token-revoke:${reviewerId}`, 60, 60);
  if (!UUID_PATTERN.test(id)) {
    throw new DirectorApiError(404, "Token tidak ditemukan.");
  }
  const token = await revokeMcpToken(config, id, `director:${reviewerId}`).catch(storeFailure);
  return jsonResponse({ token });
}
