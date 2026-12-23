# MCP permission matrix

Dashboard MCP is `POST /api/mcp` (`dashboard/lib/mcp/`). Default deny: an agent can call only the tools on its profile, and an unknown agent id can call none. Clinical tools stay on the Director's own session. This file is the matrix the root README points at.

The claude.ai custom connector signs in with OAuth and always runs as the read-only `claude-oauth` profile; see [`docs/guides/claude-connector-oauth.md`](../guides/claude-connector-oauth.md).

## Identities

| Tool | `agent` | `claude-oauth` | `director` (session) |
|---|---|---|---|
| `agent_overview` | R | R | R |
| `daftar_dokumen`, `cari_dokumen`, `baca_dokumen` (tokens: without L5_CLINICAL_ONLY) | R | R | R |
| `baca_jadwal`, `baca_jadwal_struktural` | R | | R |
| `baca_task_vault` | R | R | R |
| `baca_tugas` | R | | R |
| `baca_morning_brief`, `baca_warta` | R | R | R |
| `baca_medify` (section view, aggregate only) | R | R | R |
| `ubah_status_tugas` (Rule 39) | A | | W |
| `sinkronkan_halaman` | A | | W |
| `simpan_jadwal` | A | | W |
| `buat_arahan` | A | | W |
| `terbitkan_morning_brief`, `terbitkan_warta` | A | | W |
| `baca_handover`, `baca_roster`, `baca_insiden` | | | R |
| `usulkan_edit_dokumen` (proposal only, tokens only) | A | | |

R = read, A = write after a Director approval, W = direct write. A blank cell is denied.

`evelyn`, `alice`, `katt`, `claude-duet`, and `company-docs` were removed on 2026-12-23 and replaced by the single generic bearer-token profile `agent` and the read-only OAuth profile `claude-oauth`. `director-legacy`, `grok-ops`, and the ten per-bot Ops identities (`mel-exec-ops` through `mel-media-ops`) were also removed; legacy token variables are ignored (old tokens return 401), and an agent token map that names a removed agent id refuses every agent token (503).

## Rules

- No clinical tools for any token: `baca_handover`, `baca_roster`, `baca_insiden` return patient names and record numbers and stay Director-only.
- A token never writes directly. A write tool call queues a Director approval and runs once after it is approved.
- Knowledge tools hide `L5_CLINICAL_ONLY` documents from every token.
- `baca_medify` returns aggregate counts only. Named DPJP rows are not sent. The PHI guard runs on the section view before it is returned, and a patient identifier fails the call.
- Every profile with `baca_medify` receives the unified sectioned aggregate view (bed census, today's visits, last inpatient day and month, registered-patient total, plus finance, pharmacy, staff, payer, SATUSEHAT and diagnostics aggregates). There is no legacy unsectioned view.
- A pull older than 24 hours is still returned, with `segar: false` and the note `Data lebih dari 24 jam: tidak segar.`
- Every tool call is audit-logged under the caller's own agent id, including denials. The row names the agent, tool, and outcome, not the arguments.

## Tokens

The Director can issue and revoke self-service `mos_ag_` bearer tokens directly at `/pengguna` (**Token agent MCP**), without editing env vars or redeploying. Each token uses either `read_only` (same 8 read tools as `claude-oauth`) or `read_write_approval` (same 18 non-clinical tools as `agent`; writes still require Director approval). The raw token is shown once; only its SHA-256 hash is stored in `melinda_private.mcp_agent_tokens`.

For static env-var tokens, hashes only live on the server, as JSON under the agent id in `MELINDAOS_MCP_AGENT_TOKENS` (one hash, or a list of two while rotating). Generate a token locally:

```bash
node dashboard/scripts/mcp-agent-token.mjs agent --out <file outside the repository>
```

With `--out` the raw token is written to that file and only the SHA-256 hex is printed; without it the raw token is printed once. Put the raw token only in the agent platform. Do not commit it, and do not paste it into chat or a prompt. A hash reused across agents refuses every token.

A missing, unknown or empty bearer is 401.

## Not in this matrix

- Small-cell suppression (hiding counts below 5) is not applied. Aggregates are returned as stored.
- Claims pending, dispute age, wait time, complaints, per-indicator INM, and per-staff STR/SIP are not in the Medify snapshot.
- No agent receives a Supabase, Drive, Gmail, Notion, Search Console, or Hostinger connector through this server.
- MAAF's `ALL_ACCESS` actor is a different gateway and is not an agent identity here.
