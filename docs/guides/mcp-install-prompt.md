# MCP install and access prompts

Copy-paste prompts for an agent (Claude Code, Codex, etc.) running on a machine with a MelindaOS checkout.
Env names, paths and tools were read from the code on 2026-11-20.

| Server | Code | Transport | Purpose |
|---|---|---|---|
| Dashboard MCP | `dashboard/app/api/mcp/route.ts`, `dashboard/lib/mcp/` (`tool-schemas.ts`, `tool-handlers.ts`, `approval-runner.ts`, `tools.ts`) | HTTP JSON-RPC at `/api/mcp` | 21 dashboard tools (documents, document edit proposals, schedules, Task Vault, Morning Brief, Warta, unified sectioned Medify view; clinical handover, roster and incidents for the Director session only) |
| Agent MCP (Python) | `runtime/src/melinda_agent_mcp/server.py` | stdio (default) or Streamable HTTP | 7 local knowledge base and repo file tools only (live dashboard access goes directly to `/api/mcp`) |

The undeployed MAAF MCP HTTP server (`runtime/src/melinda_maaf/mcp_server.py`) has been retired; core `melinda_maaf` policy, gateway, and contract modules remain as library modules.

## Prompt 1 — Local Claude Code install (stdio, simplest)

For Claude Code no prompt is needed: the committed `.mcp.json` registers `melindaos-agent` (stdio, relative path) and `melindaos-dashboard` (HTTP, token from env). Open Claude Code at the capsule root, approve the server once, and run `uv sync` if the venv is missing. Use the prompt below for another client or a custom setup.

```text
Install the MelindaOS "melindaos-agent" MCP server for Claude Code on this machine.

Context:
- Repo root: <PATH_TO_MELINDAOS> (the folder holding pyproject.toml and runtime/)
- Server: runtime/src/melinda_agent_mcp/server.py, entry point main(), stdio by default.
- Python deps are in pyproject.toml (mcp>=2,<3, PyYAML). Use uv.

Steps:
1. Run `uv sync` at the repo root. Add no new dependencies.
2. Check the import:
   uv run --directory <PATH_TO_MELINDAOS> python -c "import sys; sys.path.insert(0,'runtime/src'); import melinda_agent_mcp; print('ok')"
3. Register it with project scope (writes .mcp.json at the repo root):
   claude mcp add melindaos-agent --scope project \
     --env PYTHONPATH=runtime/src \
     --env MELINDAOS_ROOT=<PATH_TO_MELINDAOS> \
     --env MELINDA_AGENT_MCP_TRANSPORT=stdio \
     -- uv run --directory <PATH_TO_MELINDAOS> python -m melinda_agent_mcp.server
4. Verify: `claude mcp list` shows melindaos-agent as connected; call agent_overview and report the result.

Rules:
- Never print, log or commit any token.
- Do not commit .mcp.json until I approve it.
- Report every command with its exit code.
```

Tools (7 local repo-file tools only): `agent_overview`, `knowledge_list`, `knowledge_search`, `knowledge_get`, `knowledge_write`, `files_list`, `file_read`. Live dashboard calls go directly to `melindaos-dashboard` (HTTP `/api/mcp`).

## Prompt 2 — Dashboard MCP (`/api/mcp`) over HTTP

```text
Connect an MCP client to the MelindaOS dashboard MCP.

Context:
- Endpoint: <BASE_URL>/api/mcp (local: http://localhost:3000/api/mcp after `pnpm --dir dashboard dev`)
- JSON-RPC 2.0: initialize, notifications/initialized, ping, tools/list, tools/call. GET returns discovery info.
- Auth (dashboard/lib/mcp/auth.ts):
  * Production, Vercel, or MELINDAOS_DIRECTOR_STORE other than "file": requires
    `Authorization: Bearer <TOKEN>` matching a named agent token (MELINDAOS_MCP_AGENT_TOKENS)
    or an OAuth bearer token (claude-oauth). Without a token only a Director login cookie is accepted.
  * Local file mode (MELINDAOS_DIRECTOR_STORE unset): no token needed.
  * The token decides the agent: an agent token from MELINDAOS_MCP_AGENT_TOKENS (katt, claude-duet,
    company-docs, alice, evelyn), or OAuth (always claude-duet, credential claude-oauth).
    tools/list shows only that agent's tools; see docs/security/PERMISSION_MATRIX.md.
    Legacy shared and per-bot tokens (director-legacy) were retired on 2026-12-23 and return 401.
  * A token never writes directly. A write tool call needs a request_id; the first call returns
    {status: "approval_required", approval_id}. The Director approves it in /director-review.
    Then repeat the identical call with approval_id added; it runs the reviewed arguments once.
    Any change to the arguments is refused. terbitkan_morning_brief and terbitkan_warta from a
    token must send the full brief/edition, dated the same day as the request. buat_arahan refuses
    a Task Vault id and any [STATUS:], [PIHAK3:] or [EKSEKUTIF] tag (ubah_status_tugas refuses them
    in catatan and pihak_ketiga). If a run's result is unknown (hasil_tidak_diketahui), check it, then
    repeat the identical call with the same request_id and no approval_id: the Director approves it again
    (or the answer is sudah_dijalankan if the earlier run did finish). A partial sinkronkan_halaman is final;
    another sync needs a new request_id. A rejected request (ditolak) is final: do not resend it under a new
    request_id without the Director. If a call says the result could not be recorded, do not call again. At most 20 open requests per agent; approvals expire after 4 hours. A Director cookie POST also needs the same-origin X-CSRF-Token.

Steps:
1. Ask me to put the token in shell env MELINDAOS_MCP_TOKEN (do not ask me to paste it in chat).
2. Register it:
   claude mcp add --transport http melindaos-dashboard <BASE_URL>/api/mcp \
     --header "Authorization: Bearer ${MELINDAOS_MCP_TOKEN}"
3. Verify tools/list returns 21 tools, including agent_overview, cari_dokumen, baca_dokumen,
   baca_jadwal, baca_task_vault, baca_morning_brief, baca_warta, baca_medify, baca_handover, baca_roster, baca_insiden.
4. Call agent_overview and report the result.

Rules:
- Write tools (simpan_jadwal, ubah_status_tugas, buat_arahan, terbitkan_morning_brief,
  terbitkan_warta, sinkronkan_halaman) change real data. Do not call them without my approval.
- Never print the token or save it to a committed file.
```

Server side (operator): give each agent its own token in `MELINDAOS_MCP_AGENT_TOKENS` (see `dashboard/.env.example`). Generate a token and its hash with `node dashboard/scripts/mcp-agent-token.mjs <agent-id> --out <file outside the repository>`: the raw token goes to that file and only the hash is printed. Release the code that knows an id before adding it to the variable, and remove an id from the variable before releasing code that no longer knows it: an unknown id refuses every agent token (503). The legacy `director-legacy` profile and its env vars (`MELINDAOS_MCP_TOKEN`, `MELINDAOS_MCP_TOKEN_HASH`, `MELINDAOS_MCP_TOKEN_HASHES`) were retired on 2026-12-23 and are ignored by `/api/mcp` (old tokens return 401; active agent tokens are never locked out with 503). A malformed entry in `MELINDAOS_MCP_AGENT_TOKENS`, or a hash equal to another configured agent token, rejects every agent token with 503, so a typo is visible at once. A Vercel env change applies only after a redeploy.

Diagnosing a 401: Vercel runtime logs carry `mcp_auth_rejected` with a `reason` (`missing`, `empty`, `format`, `mismatch`) and, for a mismatch, the first 8 hex characters of the presented token's SHA-256 (`fingerprint`). Compare it with the 8-character prefixes of the current hashes to tell a stale token from a wrong one. A successful token call logs `mcp_auth_ok` with the credential name.

Client side (this laptop): Claude Code here is Claude Duet. Its raw token lives only in the Windows user env `MELINDAOS_CLAUDE_DUET_TOKEN`. The committed `.mcp.json` registers `melindaos-dashboard` (HTTP `/api/mcp` with `${MELINDAOS_CLAUDE_DUET_TOKEN:-}`) and `melindaos-agent` (local stdio repo files only, no dashboard token passed to it), so Claude Code opened at the capsule root needs no prompt and is audited as `claude-duet`. Evelyn runs in Turnstone: the token is typed into the custom MCP connector on the computer she lives on (`Settings -> Computers -> <computer> -> Connected apps -> On this device`), server URL `https://melindaos.app/api/mcp`, sent as a bearer token. For an agent on another machine, give it the token through its own env or secret store, never in chat or a file.

## MAAF MCP (retired)

The undeployed `runtime/src/melinda_maaf/mcp_server.py` HTTP server has been retired. Core `melinda_maaf` policy, gateway, and contract modules remain as library modules (with `simrs_aggregate.py` and `mcp_auth.py` still active); no hospital backend is configured. `MAAF_ALL_ACCESS` / `MELINDAOS_MCP_ALL_ACCESS` only satisfies the actor grant: L3 still needs pre-approval, L4 answers `approval_required` and L5 (`emergency_red_flag_check`) is human-only. Official contract reference: `knowledge/10_TOOL_CONTRACTS/mcp/kb-operasional-mcp-readme.md`.

## Security checks

- **Tokenless mode is local-only.** The dashboard accepts tokenless calls in file mode, and the Python agent server accepts a tokenless call only from a loopback TCP peer and only while no extra host is allowed (setting `MELINDA_AGENT_MCP_ALLOWED_HOSTS` or `MCP_ALLOWED_HOSTS` makes a bearer token mandatory). A reverse proxy on the same machine counts as loopback, so configure a token before putting one in front. Never expose either to a network without a token.
- **Store the hash, not the raw token**, on servers (`MELINDAOS_MCP_AGENT_TOKENS`).
- **One token per agent.** A shared token cannot be revoked for one bot without breaking the rest.
- **Keep credentials separate**: the inbound MCP token is not the backend credential (`MAAF_GATEWAY_BEARER_FILE`).
- **Clinical tools**: `baca_handover`, `baca_roster` and `baca_insiden` return patient names and record numbers typed on `/klinis`. Only the signed-in Director session reaches them; every token, including the old shared one, is refused (on branch `feat/melindaos-mcp-scoped-auth`; production still runs the shared identity until it is deployed). Each read writes one row to `melinda_private.clinical_reads`, and the read fails if that row cannot be written.
- **Patient data**: `satusehat_patient_lookup` takes a NIK. Enable it only via the allowlist for an approved role.
