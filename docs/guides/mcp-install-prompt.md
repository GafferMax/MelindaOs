# MCP install and access prompts

Copy-paste prompts for an agent (Claude Code, Codex, etc.) running on a machine with a MelindaOS checkout.
Env names, paths and tools were read from the code on 2026-11-20.

| Server | Code | Transport | Purpose |
|---|---|---|---|
| Dashboard MCP | `dashboard/app/api/mcp/route.ts`, `dashboard/lib/mcp/` | HTTP JSON-RPC at `/api/mcp` | 21 dashboard tools (documents, document edit proposals, schedules, Task Vault, Morning Brief, Warta, Medify; clinical handover, roster and incidents for the Director session and `activepieces` only) |
| Agent MCP (Python) | `runtime/src/melinda_agent_mcp/server.py` | stdio (default) or Streamable HTTP | knowledge base, repo file reads, bridge to dashboard and MAAF |
| MAAF | `runtime/src/melinda_maaf/mcp_server.py` | Streamable HTTP at `/mcp` | 13 hospital tools behind the risk gateway (L1–L5) |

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
4. Optional, for dashboard_mcp_call: add --env MELINDAOS_DASHBOARD_URL=<DASHBOARD_URL>
   (e.g. http://localhost:3000). The dashboard token goes in env MELINDAOS_DASHBOARD_AGENT_TOKEN
   (this agent's own token, so approvals and audit name it); MELINDAOS_MCP_TOKEN, the shared
   director-legacy token, is only a migration fallback for this stdio server (decided by main(), not by an env var); an HTTP-run agent
   server never sends it. Set by a human, never written to a committed file.
5. Optional, restrict tools: --env MELINDA_AGENT_MCP_TOOL_ALLOWLIST=agent_overview,knowledge_search,knowledge_get
   (empty or "*" enables every tool, including knowledge_write).
6. Verify: `claude mcp list` shows melindaos-agent as connected; call agent_overview and report the result.

Rules:
- Never print, log or commit any token.
- Do not commit .mcp.json until I approve it.
- Report every command with its exit code.
```

Tools: `agent_overview`, `knowledge_list`, `knowledge_search`, `knowledge_get`, `knowledge_write`, `files_list`, `file_read`, `dashboard_mcp_call`, `maaf_call`.

## Prompt 2 — Dashboard MCP (`/api/mcp`) over HTTP

```text
Connect an MCP client to the MelindaOS dashboard MCP.

Context:
- Endpoint: <BASE_URL>/api/mcp (local: http://localhost:3000/api/mcp after `pnpm --dir dashboard dev`)
- JSON-RPC 2.0: initialize, notifications/initialized, ping, tools/list, tools/call. GET returns discovery info.
- Auth (dashboard/lib/mcp/auth.ts):
  * Production, Vercel, or MELINDAOS_DIRECTOR_STORE other than "file": requires
    `Authorization: Bearer <TOKEN>` matching an agent token (MELINDAOS_MCP_AGENT_TOKENS), a legacy
    per-bot token (MELINDAOS_MCP_TOKEN_HASHES) or the old shared token (MELINDAOS_MCP_TOKEN /
    MELINDAOS_MCP_TOKEN_HASH). Without a token only a Director login cookie is accepted.
  * Local file mode (MELINDAOS_DIRECTOR_STORE unset): no token needed.
  * The token decides the agent: an agent token from MELINDAOS_MCP_AGENT_TOKENS (katt, claude-duet,
    company-docs, alice, evelyn, grokbot, activepieces). A legacy per-bot or shared token runs as director-legacy.
    tools/list shows only that agent's tools; see docs/security/PERMISSION_MATRIX.md. A legacy
    token's name (for example `grokbot`, or `shared`) is kept for logs, rate limits and audit rows,
    and keeps one bot's request_id and approvals apart from another's; it grants nothing.
  * No token except activepieces writes directly (activepieces runs its writes at once, still with a
    request_id). A write tool call needs a request_id; the first call returns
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

Server side (operator): give each agent its own token in `MELINDAOS_MCP_AGENT_TOKENS` (see `dashboard/.env.example`). Generate a token and its hash with `node dashboard/scripts/mcp-agent-token.mjs <agent-id> --out <file outside the repository>`: the raw token goes to that file and only the hash is printed. Release the code that knows an id before adding it to the variable, and remove an id from the variable before releasing code that no longer knows it: an unknown id refuses every agent token (503). Until some other legacy client has moved, its token in `MELINDAOS_MCP_TOKEN_HASHES` (one `name=sha256hex` entry, comma-separated) keeps working as `director-legacy`: no clinical tools, writes only after a Director approval. A malformed entry, or a hash equal to another configured token, rejects every token with 503, so a typo is visible at once. The legacy `MELINDAOS_MCP_TOKEN_HASH` is still accepted as credential `shared`; remove both legacy settings once every bot has moved. A Vercel env change applies only after a redeploy. Per-bot tokens were issued on 2026-11-26, one per platform (the operator laptop and GrokBot, whose agents share one token); production holds only hashes.

Diagnosing a 401: Vercel runtime logs carry `mcp_auth_rejected` with a `reason` (`missing`, `empty`, `format`, `mismatch`) and, for a mismatch, the first 8 hex characters of the presented token's SHA-256 (`fingerprint`). Compare it with the 8-character prefixes of the current hashes to tell a stale token from a wrong one. A successful token call logs `mcp_auth_ok` with the credential name.

Client side (this laptop): Claude Code here is Claude Duet. Its raw token lives only in the Windows user env `MELINDAOS_CLAUDE_DUET_TOKEN`. The committed `.mcp.json` registers `melindaos-dashboard` with `${MELINDAOS_CLAUDE_DUET_TOKEN:-}` and hands the same token to `melindaos-agent` as `MELINDAOS_DASHBOARD_AGENT_TOKEN`, so Claude Code opened at the capsule root needs no prompt and is audited as `claude-duet`. Evelyn runs in Turnstone: the token is typed into the custom MCP connector on the computer she lives on (`Settings -> Computers -> <computer> -> Connected apps -> On this device`), server URL `https://melindaos.app/api/mcp`, sent as a bearer token. Grokbot (id `grokbot`): in the Grok Bot desktop app, `Connect apps -> Add a custom connector`, type `Remote HTTPS`, the same server URL, and an HTTP header `Authorization` with value `Bearer <token>`. Its hash goes in `MELINDAOS_MCP_GROKBOT_TOKEN_HASH`, so the write-only agent map stays untouched. Activepieces (id `activepieces`): in the MCP Client piece's connection, or an agent's MCP server tool, the same server URL, transport `Streamable HTTP` and authentication `Bearer Token` (`Access Token` on an agent) holding the raw token without the word `Bearer`. It has full access: clinical tools, and writes without an approval. Its hash goes in `MELINDAOS_MCP_ACTIVEPIECES_TOKEN_HASH`. For an agent on another machine, give it the token through its own env or secret store, never in chat or a file.

## Prompt 3 — Run the MAAF MCP (HTTP, operators only)

```text
Run the MelindaOS MAAF MCP server for one trust domain.

Context: runtime/src/melinda_maaf/mcp_server.py, ASGI `app`, endpoint /mcp.
Official guide: knowledge/10_TOOL_CONTRACTS/mcp/kb-operasional-mcp-readme.md.

Env (set by the operator):
- MAAF_ACTOR_ROLE      ALL_ACCESS, the only recognized role (never chosen by the model)
- MAAF_TOOL_ALLOWLIST  exact tool list, comma-separated; empty enables no tools
- Inbound auth, one of:
  * MELINDA_AGENT_MCP_BEARER_MAP_FILE  JSON {producer_id: sha256_hex}
  * MELINDAOS_MCP_TOKEN_HASH / MELINDAOS_MCP_TOKEN  one master token
  * MAAF_MCP_BEARER_FILE  file holding the bearer token
- MAAF_BACKEND_URL     target backend; without it requests stop in local mode

Commands:
  uv sync
  uv run uvicorn --app-dir runtime/src melinda_maaf.mcp_server:app --host 127.0.0.1 --port 8000

Client access: `Authorization: Bearer <TOKEN>` to http://127.0.0.1:8000/mcp.

Rules:
- L3 tools need pre-approval, L4 tools need human approval and L5 (emergency_red_flag_check) is
  human-only, also with MAAF_ALL_ACCESS set (since 2026-11-28 it only names the actor).
- Bind to 127.0.0.1 unless I approve public HTTPS exposure.
- Do not change allowed_roles in tool-contracts.yaml without my approval.
```

## Security checks

- **Tokenless mode is local-only.** The dashboard accepts tokenless calls in file mode, and the Python agent server accepts a tokenless call only from a loopback TCP peer and only while no extra host is allowed (setting `MELINDA_AGENT_MCP_ALLOWED_HOSTS` or `MCP_ALLOWED_HOSTS` makes a bearer token mandatory). A reverse proxy on the same machine counts as loopback, so configure a token before putting one in front. Never expose either to a network without a token.
- **Store the hash, not the raw token**, on servers (`MELINDAOS_MCP_AGENT_TOKENS`, `MELINDAOS_MCP_TOKEN_HASHES`, `MELINDAOS_MCP_TOKEN_HASH`).
- **One token per agent.** A shared token cannot be revoked for one bot without breaking the rest.
- **Keep credentials separate**: the inbound MCP token is not the backend credential (`MAAF_GATEWAY_BEARER_FILE`).
- **Clinical tools**: `baca_handover`, `baca_roster` and `baca_insiden` return patient names and record numbers typed on `/klinis`. Only the signed-in Director session and, since 2026-12-28, the `activepieces` token reach them; every other token, including the old shared one, is refused (on branch `feat/melindaos-mcp-scoped-auth`; production still runs the shared identity until it is deployed). Each read writes one row to `melinda_private.clinical_reads`, and the read fails if that row cannot be written.
- **Patient data**: `satusehat_patient_lookup` takes a NIK. Enable it only via the allowlist for an approved role.
